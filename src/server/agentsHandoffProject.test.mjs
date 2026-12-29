// `agent_handoff` names the project a task runs in (the lead's own conversation lives in Manta's folders, where nothing may run; a task
// may also be handed to another project than the chat's): the same folder verification as an agent's own start (`usableFolder`), the
// requested project's seat / learned rules / knowledge pin, the record that places the task in that project, continueJob that keeps the
// stored project, and `agent_projects` for the lead. Fakes for opencode, the delegate and the project registry; real folders; nothing live.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, readdir, symlink, rm, realpath } from "node:fs/promises";
import fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createAgentsEngine, HANDOFF_NEEDS_PROJECT, OWN_CHAT_ONLY } from "./agents.mjs";
import { createDelegateEngine } from "./delegate.mjs";
import { DEFAULT_MAX_RUNNING_JOBS } from "../shared/jobLimit.mjs";
import { createSecretAccess } from "./secretAccess.mjs";
import { createRemoteJobs } from "../coordinator/runs/remoteJobs.mjs";
import { buildPack } from "../coordinator/workers/packs.mjs";
import { createSecretScanner } from "./knowledge/secretScan.mjs";
import { attachedFilesNoteFile, withAttachedFiles } from "../shared/attachedFiles.mjs";
import { uploadRoot } from "../shared/paths.mjs";
import { _resetDbHandle } from "./opencodeDb.mjs";
import { createFixtureDb, withFixtureDb } from "./fixtures/opencodeV2DbFixture.mjs";
import { validateEntry, projectPatterns } from "./projectActions.mjs";
import { createIdentityResolver, createProjectRegistry, emptyRegistry } from "./knowledge/identity.mjs";
import { execGitRunner } from "./knowledge/testHelpers.mjs";
import { MODES } from "../shared/autonomyShared.mjs";
import { scopeRefusal } from "./projectScope.mjs";
import { renderLearned } from "./agentLearning.mjs";
import { agentProjectEngineDeps, makeAgentProjectFixture, projectRegistry, checkUntrackedLaunches, RONDA, MANTAUI, ATLAS } from "./fixtures/agentProjectFixture.mjs";

const LEAD_SES = "ses_lead"; // Manta's own conversation (its folder is ~/.manta/agents/manta/home)
const PROJ_SES = "ses_mantaui"; // an ordinary chat in the MantaUI project

async function fixture({ makeDelegate, requestDelivery, registry, topicsLead, chatAutoAllow = true } = {}) {
  const base = await mkdtemp(join(tmpdir(), "agents-handoff-project-"));
  const home = join(base, "home");
  const root = join(home, ".manta", "agents"); // where the box keeps them: inside Manta's own folders
  await mkdir(root, { recursive: true });
  const { templatesDir, folders, dirSlug } = await makeAgentProjectFixture(base, { canonicalFolders: true, extra: "model: anthropic/claude-sonnet-5-5\n" });
  const world = {
    projects: new Map([
      [RONDA, { slug: RONDA, displayName: "Ronda", paths: [folders[RONDA]] }],
      [MANTAUI, { slug: MANTAUI, displayName: "MantaUI", paths: [folders[MANTAUI]] }],
    ]),
    dirSlug,
    messages: {},
    sessions: {
      [LEAD_SES]: { id: LEAD_SES, directory: join(root, "manta", "home") },
      [PROJ_SES]: { id: PROJ_SES, directory: folders[MANTAUI] },
    },
    records: [],
    seq: 0,
  };
  const calls = { startJob: [], startApproval: [], continueJob: [], reads: [] };
  const recordingFs = { ...fsPromises, readFile: async (p, ...a) => (calls.reads.push(String(p)), fsPromises.readFile(p, ...a)) };
  const register = (input) => {
    const job = {
      id: `job${++world.seq}`,
      status: "running",
      launchState: "running",
      specialist: true,
      branch: input.isolation === "worktree" ? `agent/dev/${input.name}` : null,
      ...Object.fromEntries(["parentSessionID", "parentDirectory", "agent", "isolation", "name", "title", "project", "startedFrom", "knowledgeProject", "requestedBy", "prompt", "seatAdded"].filter((k) => input[k] !== undefined).map((k) => [k, input[k]])),
    };
    world.records.push(job);
    return { ok: true, job };
  };
  const delegate = makeDelegate?.({ home, folders, world }) ?? {
    startJob: async (i) => (calls.startJob.push(i), register(i)),
    startJobWithApproval: async (i) => (calls.startApproval.push(i), register(i)),
    continueJob: async (id, input) => {
      calls.continueJob.push({ id, input });
      const old = world.records.find((j) => j.id === id);
      const job = { ...old, id: `job${++world.seq}`, continues: id, status: "running" };
      world.records.push(job);
      return { ok: true, job };
    },
    loadRecords: async () => world.records.map((j) => structuredClone(j)),
    loadRecordsStrict: async () => world.records.map((j) => structuredClone(j)),
    settleSeat: async () => ({ ok: true }),
  };
  const baseDeps = agentProjectEngineDeps(world);
  const engine = createAgentsEngine({
    ...baseDeps,
    requestDelivery,
    ...(topicsLead ? { topicsLead } : {}),
    root,
    home,
    templatesDir,
    fs: recordingFs,
    oc: {
      ...baseDeps.oc,
      listQuestions: async () => [],
    },
    delegate,
    tmux: { listProjects: async () => [], newWindow: async () => ({ windowIndex: 3 }), newSession: async () => ({ windowIndex: 0 }), restampSessionId: async () => {} },
    registry: registry ?? projectRegistry(world),
    jobSessionState: async (sid, o) => (typeof delegate.jobSessionState === "function" ? delegate.jobSessionState(sid, o) : "none"), // the real delegate answers for a job's session
    configGet: async () => ({ chatAutoAllow }),
    autonomyPolicy: async () => MODES.balanced,
    listApprovedModels: async () => ["anthropic/claude-sonnet-5-5"],
    syncState: { refreshNow: async () => {} },
  });
  await engine.init();
  return { base, root, home, folders, engine, world, calls, cleanup: () => rm(base, { recursive: true, force: true }) };
}

let seq = 0;
/** A handoff call of the lead in `sessionID`, with the live `agent_handoff` part in the transcript (its input is the call's own). */
function hCall(f, over = {}, sessionID = LEAD_SES) {
  const n = ++seq;
  const body = { sessionID, messageID: `msg_${n}`, callID: `call_${n}`, agent: "dev", title: "Brand board mockups", brief: "Make three brand directions.", ...over };
  const input = Object.fromEntries(["agent", "title", "brief", "project", "continueJob", "topic", "item", "base", "model"].filter((k) => body[k] !== undefined).map((k) => [k, body[k]]));
  (f.world.messages[sessionID] ??= []).push({
    info: { id: body.messageID, role: "assistant", agent: "build", ...(body.parentID ? { parentID: body.parentID } : {}) },
    parts: [{ type: "tool", tool: "agent_handoff", callID: body.callID, state: { status: "running", input } }],
  });
  return body;
}
function pCall(f, sessionID = LEAD_SES, agent = "build") {
  const n = ++seq;
  const body = { sessionID, messageID: `msg_${n}`, callID: `call_${n}` };
  (f.world.messages[sessionID] ??= []).push({ info: { id: body.messageID, role: "assistant", agent }, parts: [{ type: "tool", tool: "agent_projects", callID: body.callID, state: { status: "running", input: {} } }] });
  return body;
}
const refused = (r, text) => (assert.equal(r.ok, false, JSON.stringify(r)), assert.equal(r.error, text), r);
const started = (f) => [...f.calls.startJob, ...f.calls.startApproval];
const nothingStarted = (f) => {
  assert.equal(started(f).length + f.calls.continueJob.length, 0, "nothing was started");
  assert.equal(f.world.records.length, 0, "no job record");
};
const writeMemory = async (f) => {
  await mkdir(join(f.root, "dev", "seats"), { recursive: true });
  await writeFile(join(f.root, "dev", "seats", `${RONDA}.md`), "RONDA-BRIEF: ship small commits.\n");
  await writeFile(join(f.root, "dev", "seats", `${MANTAUI}.md`), "MANTAUI-BRIEF: only for MantaUI.\n");
  await mkdir(join(f.root, ".learned", "dev"), { recursive: true });
  await writeFile(join(f.root, ".learned", "dev", `${RONDA}.md`), renderLearned([{ id: "lr_aaaaaaaa", rule: "RONDA-RULE use pnpm", createdAt: 1 }]));
  await writeFile(join(f.root, ".learned", "dev", `${MANTAUI}.md`), renderLearned([{ id: "lr_cccccccc", rule: "MANTAUI-RULE use npm", createdAt: 1 }]));
};

test("boot-registered handoff launches exactly once outside pilot and after opt-out", async (t) => {
  await checkUntrackedLaunches(t, fixture, {
    sessionId: PROJ_SES, projectSlug: MANTAUI,
    launch: (f) => f.engine.handoff(hCall(f, {}, PROJ_SES)), jobCount: (f) => started(f).length,
  });
});

test("the lead's own conversation + a project: the task runs in that project's verified folder with that project's context", async () => {
  const f = await fixture();
  try {
    await writeMemory(f);
    f.world.messages[LEAD_SES] = [{ info: { id: "m0", role: "user" }, parts: [{ type: "text", text: "CONVERSATION-ABOUT-MANTAUI" }] }];
    const r = await f.engine.handoff(hCall(f, { project: RONDA }));
    assert.equal(r.ok, true, JSON.stringify(r));
    const input = started(f)[0];
    assert.equal(input.parentDirectory, f.folders[RONDA]);
    assert.equal(input.parentSessionID, LEAD_SES, "the result comes back to the asking conversation");
    assert.equal(input.agent, "agent-dev");
    assert.equal(input.isolation, "worktree");
    assert.equal(input.requestedBy, "manta");
    assert.deepEqual(input.project, { slug: RONDA, name: "Ronda" });
    assert.equal(input.startedFrom, "lead-handoff");
    assert.equal(input.knowledgeProject, RONDA);
    assert.match(input.prompt, /RONDA-BRIEF/);
    assert.match(input.prompt, /RONDA-RULE/);
    assert.doesNotMatch(input.prompt, /MANTAUI-BRIEF|MANTAUI-RULE/);
    assert.deepEqual(f.world.records[0].project, { slug: RONDA, name: "Ronda" });
    const fleet = JSON.parse(await readFile(join(f.root, ".fleet.json"), "utf-8"));
    assert.equal(Object.values(fleet.counts)[0].dev[RONDA], 1, "counted for the requested project");
  } finally {
    await f.cleanup();
  }
});

test("a project without a seat gets one, by id (the requested project, never one re-derived from a folder)", async () => {
  const f = await fixture();
  try {
    const r = await f.engine.handoff(hCall(f, { project: RONDA }));
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(await readFile(join(f.root, "dev", "seats", `${RONDA}.md`), "utf-8"));
    assert.deepEqual(started(f)[0].seatAdded, { project: RONDA, projectName: "Ronda" });
  } finally {
    await f.cleanup();
  }
});

test("the lead's own conversation without a project: the refusal says what to do, nothing is read or started", async () => {
  const f = await fixture();
  try {
    assert.equal(HANDOFF_NEEDS_PROJECT, "Name the project: call agent_projects and pass its id as project");
    f.calls.reads.length = 0;
    refused(await f.engine.handoff(hCall(f)), HANDOFF_NEEDS_PROJECT);
    nothingStarted(f);
    assert.deepEqual(f.calls.reads.filter((p) => p.includes("/seats/") || p.includes(".learned")), []);
  } finally {
    await f.cleanup();
  }
});

test("the Architect from the lead's own conversation still needs no project (it runs in the neutral home folder)", async () => {
  const f = await fixture();
  try {
    const r = await f.engine.handoff(hCall(f, { agent: "architect" }));
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(started(f)[0].parentDirectory, f.home);
    assert.equal("project" in started(f)[0], false);
  } finally {
    await f.cleanup();
  }
});

test("an unknown, unregistered, folderless or Manta-folder project is refused before any memory is read", async () => {
  const f = await fixture();
  try {
    await writeMemory(f);
    await mkdir(join(f.home, ".manta", "somewhere"), { recursive: true });
    const link = join(f.base, "projects", "atlas-link");
    await symlink(join(f.home, ".manta", "somewhere"), link);
    f.world.dirSlug.set(await realpath(link), ATLAS);
    f.world.projects.set(ATLAS, { slug: ATLAS, displayName: "Atlas", paths: [link] });
    f.world.projects.get(RONDA).paths = [join(f.base, "projects", "gone")];
    f.calls.reads.length = 0;
    const sentence = "No project with that id; call agent_projects and use an id from its list";
    for (const [project, text] of [
      ["no-such-project", sentence],
      ["../etc", sentence],
      ["/etc", sentence],
      [RONDA, "Ronda has no folder on this box"],
      [ATLAS, "Atlas has no folder on this box"],
    ]) {
      refused(await f.engine.handoff(hCall(f, { project })), text);
      // a project chat: a project the box knows is refused as another project's, an unknown id as unknown
      const known = f.world.projects.get(project);
      refused(await f.engine.handoff(hCall(f, { project }, PROJ_SES)), known ? scopeRefusal("MantaUI", known.displayName, "started") : sentence);
    }
    nothingStarted(f);
    assert.deepEqual(f.calls.reads.filter((p) => p.includes("/seats/") || p.includes(".learned")), [], "no seat and no learned rule was read");
  } finally {
    await f.cleanup();
  }
});

test("a project chat without a project is unchanged: the chat's own folder, no project fields", async () => {
  const f = await fixture();
  try {
    await writeMemory(f);
    const r = await f.engine.handoff(hCall(f, {}, PROJ_SES));
    assert.equal(r.ok, true, JSON.stringify(r));
    const input = started(f)[0];
    assert.equal(input.parentDirectory, f.folders[MANTAUI]);
    assert.equal(input.parentSessionID, PROJ_SES);
    for (const k of ["project", "startedFrom", "knowledgeProject"]) assert.equal(k in input, false, k);
    assert.match(input.prompt, /MANTAUI-BRIEF/);
    assert.match(input.prompt, /MANTAUI-RULE/);
  } finally {
    await f.cleanup();
  }
});

test("a project chat naming its OWN project is the same as naming none (its folder, which may be a worktree, stays)", async () => {
  const f = await fixture();
  try {
    const r = await f.engine.handoff(hCall(f, { project: MANTAUI }, PROJ_SES));
    assert.equal(r.ok, true, JSON.stringify(r));
    const input = started(f)[0];
    assert.equal(input.parentDirectory, f.folders[MANTAUI]);
    for (const k of ["project", "startedFrom", "knowledgeProject"]) assert.equal(k in input, false, k);
  } finally {
    await f.cleanup();
  }
});

test("a project chat handing off to ANOTHER project is refused: nothing starts and nothing of that project is read", async () => {
  const f = await fixture();
  try {
    await writeMemory(f);
    f.calls.reads.length = 0;
    refused(await f.engine.handoff(hCall(f, { project: RONDA }, PROJ_SES)), scopeRefusal("MantaUI", "Ronda", "started"));
    nothingStarted(f);
    assert.deepEqual(f.calls.reads.filter((p) => p.includes("/seats/") || p.includes(".learned")), []);
  } finally {
    await f.cleanup();
  }
});

// A handoff that continues a topic's work names it: the topic is checked against the calling chat before anything starts, then travels on the job record
// (with the user message the turn answers) for the topics' floor.
const topicsOf = (mine) => ({
  projectChatOf: async () => ({ slug: "x", liveSessionId: PROJ_SES }),
  topicInChat: (sessionId, topicId) => (sessionId === PROJ_SES && mine.includes(topicId) ? { ok: true, topicId } : { ok: false, error: "That topic isn't in this chat." }),
});

test("a handoff naming a topic of its chat carries it, and the message its turn answers, on the job; a topic of another chat is refused and nothing starts", async () => {
  const f = await fixture({ topicsLead: topicsOf(["t_logo"]) });
  try {
    const r = await f.engine.handoff(hCall(f, { topic: "t_logo", parentID: "msg_user_dot" }, PROJ_SES));
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(started(f)[0].topicId, "t_logo");
    assert.equal(started(f)[0].turnMessageId, "msg_user_dot");
    const before = started(f).length;
    refused(await f.engine.handoff(hCall(f, { topic: "t_theirs" }, PROJ_SES)), "That topic isn't in this chat.");
    assert.equal(started(f).length, before, "a refused topic starts nothing");
  } finally {
    await f.cleanup();
  }
});

test("a handoff that names no topic carries none (only the turn's message); a box with no topics refuses a named one", async () => {
  const f = await fixture({ topicsLead: topicsOf(["t_logo"]) });
  try {
    assert.equal((await f.engine.handoff(hCall(f, { parentID: "msg_user_1" }, PROJ_SES))).ok, true);
    assert.equal("topicId" in started(f)[0], false);
    assert.equal(started(f)[0].turnMessageId, "msg_user_1");
  } finally {
    await f.cleanup();
  }
  const bare = await fixture();
  try {
    refused(await bare.engine.handoff(hCall(bare, { topic: "t_logo" }, PROJ_SES)), "Topics exist only in a project's chat with Manta.");
    nothingStarted(bare);
  } finally {
    await bare.cleanup();
  }
});

test("a fix round (continueJob) can name the topic too; a handoff naming a tracker item stamps it for the floor", async () => {
  const f = await fixture({ topicsLead: topicsOf(["t_logo"]) });
  try {
    const first = await f.engine.handoff(hCall(f, { item: "#12" }, PROJ_SES));
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.deepEqual(started(f)[0].itemRef, { item: "#12", project: MANTAUI });
    f.world.records[0].status = "done";
    const again = await f.engine.handoff(hCall(f, { continueJob: first.jobId, topic: "t_logo", brief: "Round 2.", parentID: "msg_user_2" }, PROJ_SES));
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(f.calls.continueJob[0].input.topicId, "t_logo");
    assert.equal(f.calls.continueJob[0].input.turnMessageId, "msg_user_2");
  } finally {
    await f.cleanup();
  }
});

test("a handoff naming a base passes it to the launch; none names none; a fix round can't name one", async () => {
  const f = await fixture();
  try {
    const plain = await f.engine.handoff(hCall(f, {}, PROJ_SES));
    assert.equal(plain.ok, true, JSON.stringify(plain));
    assert.equal("base" in started(f)[0], false, "no base named: the launch asks for the default");
    const stacked = await f.engine.handoff(hCall(f, { base: "feature/stack-me", title: "Stacked work", brief: "Build on the feature branch." }, PROJ_SES));
    assert.equal(stacked.ok, true, JSON.stringify(stacked));
    assert.equal(started(f)[1].base, "feature/stack-me");
    f.world.records[0].status = "done";
    refused(await f.engine.handoff(hCall(f, { continueJob: plain.jobId, base: "other", brief: "Round 2." }, PROJ_SES)), "A fix round keeps its task's branch; `base` only applies to a new task");
    assert.equal(f.calls.continueJob.length, 0, "nothing was continued");
  } finally {
    await f.cleanup();
  }
});

test("continueJob from the lead's own conversation keeps the stored project; a project that disagrees is refused", async () => {
  const f = await fixture();
  try {
    const first = await f.engine.handoff(hCall(f, { project: RONDA }));
    assert.equal(first.ok, true, JSON.stringify(first));
    f.world.records[0].status = "done";
    // no project needed
    const again = await f.engine.handoff(hCall(f, { continueJob: first.jobId, brief: "Fix round: darker palette." }));
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(f.calls.continueJob.length, 1);
    // the same project is fine
    f.world.records.at(-1).status = "done";
    assert.equal((await f.engine.handoff(hCall(f, { continueJob: first.jobId, project: RONDA }))).ok, true);
    // another project: refused, nothing continued
    const before = f.calls.continueJob.length;
    refused(await f.engine.handoff(hCall(f, { continueJob: first.jobId, project: MANTAUI })), "That task is in Ronda; continue it there or start a new task");
    assert.equal(f.calls.continueJob.length, before);
  } finally {
    await f.cleanup();
  }
});

test("continueJob of a task handed off in a project chat (no project stored) refuses a project that is not its own", async () => {
  const f = await fixture();
  try {
    const first = await f.engine.handoff(hCall(f, {}, PROJ_SES));
    assert.equal(first.ok, true);
    f.world.records[0].status = "done";
    refused(await f.engine.handoff(hCall(f, { continueJob: first.jobId, project: RONDA }, PROJ_SES)), scopeRefusal("MantaUI", "Ronda", "started"));
    assert.equal(f.calls.continueJob.length, 0);
    assert.equal((await f.engine.handoff(hCall(f, { continueJob: first.jobId, project: MANTAUI }, PROJ_SES))).ok, true, "its own project is fine");
  } finally {
    await f.cleanup();
  }
});

test("the call binding still holds: a body whose project differs from the live call's input is refused", async () => {
  const f = await fixture();
  try {
    const b = hCall(f, { project: RONDA });
    refused(await f.engine.handoff({ ...b, project: MANTAUI }), "Only the lead can hand off work");
    nothingStarted(f);
  } finally {
    await f.cleanup();
  }
});

test("agent_projects answers for the lead, from its own conversation and from a project chat, without seats", async () => {
  const f = await fixture();
  try {
    await writeMemory(f);
    for (const sid of [LEAD_SES, PROJ_SES]) {
      const r = await f.engine.chatProjects(pCall(f, sid));
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.seats, false);
      // a project chat is listed its own project only
      assert.deepEqual(r.projects.map((p) => p.id).sort(), sid === LEAD_SES ? [MANTAUI, RONDA].sort() : [MANTAUI]);
      assert.ok(r.projects.every((p) => p.seated === false && p.brief === ""), "a lead has no seats");
      assert.equal(r.projects.find((p) => p.id === MANTAUI).folder, f.folders[MANTAUI]);
    }
  } finally {
    await f.cleanup();
  }
});

test("folders outside any repository are projects of their own: agent_projects lists each with its folder, agent_handoff starts a task in one, and neither is the other", async () => {
  const plains = await mkdtemp(join(tmpdir(), "agents-plain-projects-"));
  let doc = emptyRegistry();
  const registry = createProjectRegistry({ resolver: createIdentityResolver({ git: execGitRunner(), cacheMs: 0, home: join(plains, "nobody-home") }), load: async () => doc, save: async (d) => void (doc = JSON.parse(JSON.stringify(d))) });
  const handbook = await realpath(await mkdir(join(plains, "handbook"), { recursive: true }).then(() => join(plains, "handbook")));
  const recipes = await realpath(await mkdir(join(plains, "recipes"), { recursive: true }).then(() => join(plains, "recipes")));
  const [a, b] = [await registry.identify(handbook), await registry.identify(recipes)];
  assert.notEqual(a.slug, b.slug);
  const f = await fixture({ registry });
  try {
    const listed = await f.engine.chatProjects(pCall(f, LEAD_SES));
    assert.equal(listed.ok, true, JSON.stringify(listed));
    assert.deepEqual(listed.projects.map((p) => [p.id, p.folder]).sort(), [[a.slug, handbook], [b.slug, recipes]].sort());
    for (const [project, folder] of [[a.slug, handbook], [b.slug, recipes]]) {
      const r = await f.engine.handoff(hCall(f, { project }));
      assert.equal(r.ok, true, JSON.stringify(r));
      const started = [...f.calls.startJob, ...f.calls.startApproval].at(-1);
      assert.equal(started.parentDirectory, folder, "the task runs in that project's own folder");
      assert.equal(started.project.slug, project);
      assert.equal(started.isolation, "worktree", "an editing agent, not read-only");
    }
  } finally {
    await f.cleanup();
    await rm(plains, { recursive: true, force: true });
  }
});

test("agent_projects is still refused in a session nobody leads, and agent_start_task stays an agent's own", async () => {
  const f = await fixture();
  try {
    f.world.sessions.ses_unknown = undefined;
    refused(await f.engine.chatProjects(pCall(f, "ses_unknown")), OWN_CHAT_ONLY);
    f.world.sessions.ses_child = { id: "ses_child", parentID: LEAD_SES, directory: "/wt/x" };
    refused(await f.engine.chatProjects(pCall(f, "ses_child")), `${OWN_CHAT_ONLY}: this chat is a subagent's session`);
    const n = ++seq;
    const b = { sessionID: LEAD_SES, messageID: `msg_${n}`, callID: `call_${n}`, project: RONDA, title: "t", brief: "b" };
    (f.world.messages[LEAD_SES] ??= []).push({ info: { id: b.messageID, role: "assistant", agent: "build" }, parts: [{ type: "tool", tool: "agent_start_task", callID: b.callID, state: { status: "running", input: { project: RONDA, title: "t", brief: "b" } } }] });
    refused(await f.engine.chatStart(b), OWN_CHAT_ONLY);
    nothingStarted(f);
  } finally {
    await f.cleanup();
  }
});

test("the lead's mechanics say: a project chat's task runs in that project, problems elsewhere are told and not filed; in your own conversation name one", async () => {
  const f = await fixture();
  try {
    const brief = await f.engine.leadBrief(PROJ_SES);
    assert.equal(brief.status, "ok");
    assert.match(brief.text, /A task from a project's chat runs in that project\./);
    assert.match(brief.text, /tell the user in one line and don't file it there/);
    assert.match(brief.text, /In your own conversation you must name one with `project`/);
    assert.match(brief.text, /agent_projects/);
  } finally {
    await f.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Through the REAL delegate engine (injected fakes for opencode / git / tmux / the project page / the knowledge pin): what the delegate does
// with the target project — the rules and the project page's commands, the knowledge pin, a folder that is not a git repository.
// ---------------------------------------------------------------------------

const pageEntry = (kind, command) => validateEntry({ kind, command, what: "x", file: null });
const RONDA_PAGE = [pageEntry("deploy", "make ronda-release")];
const MANTAUI_PAGE = [pageEntry("deploy", "make mantaui-ship")];
const bashDenies = (rules) => rules.filter((r) => r.permission === "bash" && r.action === "deny").map((r) => r.pattern);

/** A delegate engine over one in-memory world. `opts.git`: the folders that are git repositories; `opts.pin`: the knowledge pin. */
function realDelegate({ home, folders, world }, opts) {
  const jobs = [];
  const sessions = new Map();
  const leadHome = join(home, ".manta", "agents", "manta", "home");
  const windows = [{ index: 0, opencodeSessionId: PROJ_SES, paneCurrentPath: folders[MANTAUI] }, { index: 1, opencodeSessionId: LEAD_SES, paneCurrentPath: leadHome }, { index: 2, opencodeSessionId: JOB_CHILD, paneCurrentPath: folders[MANTAUI] }]; // a job's window outlives the job
  const rec = { addWorktree: [], rmWorktree: [], create: [], move: [], send: [], window: [], kill: [], del: [], asked: [], pin: [] };
  const pages = new Map([[folders[RONDA], RONDA_PAGE], [folders[MANTAUI], MANTAUI_PAGE]]);
  const deps = {
    home,
    getWindowOption: async () => "job",
    sleep: async () => {},
    load: async () => jobs.map((j) => structuredClone(j)),
    save: async (next) => void jobs.splice(0, jobs.length, ...next.map((j) => structuredClone(j))),
    publish: () => {},
    now: () => 1_700_000_000_000,
    listProjects: async () => [{ tmuxSession: "proj", defaultCwd: folders[MANTAUI], windows: windows.map((w) => ({ ...w })) }],
    newWindow: async (i) => {
      rec.window.push(i);
      const index = 5 + rec.window.length;
      windows.push({ index, opencodeSessionId: i.existingSessionId, paneCurrentPath: i.cwd });
      return { sessionId: i.existingSessionId, windowIndex: index };
    },
    stampOwner: async () => {},
    killWindow: async (i) => {
      rec.kill.push(i);
    },
    gitAddWorktree: async ({ cwd, name }) => {
      rec.addWorktree.push({ cwd, name });
      if (!opts.git.has(cwd)) throw new Error("not a git repository");
      return { path: `/wt/${name}`, branch: `job/${name}` };
    },
    gitRemoveWorktree: async (i) => (rec.rmWorktree.push(i), { removed: true }),
    gitRun: async (args) => {
      // `rev-parse --verify` is the question "does this folder have a commit?": a folder that is not a repository says so
      if (args.includes("--verify") && !opts.git.has(args[args.indexOf("-C") + 1])) throw new Error("git exited 128: fatal: not a git repository (or any of the parent directories): .git");
      return { stdout: args.includes("rev-parse") ? "abc123\n" : "" };
    },
    readSession: async (sid) => (sessions.has(sid) ? { state: "found", session: structuredClone(sessions.get(sid)) } : { state: "missing" }),
    listActiveIds: async () => [],
    listChildSessions: async () => [],
    listRawTimeline: async () => [],
    listInbox: async () => [],
    createChildSession: async (i) => {
      rec.create.push(i);
      sessions.set(i.id, { id: i.id, parentID: i.parentID, directory: folders[MANTAUI], agent: i.agent, permissions: i.permission });
      return { id: i.id };
    },
    moveSession: async (sid, directory) => {
      rec.move.push({ sid, directory });
      Object.assign(sessions.get(sid), { directory, outcome: "succeeded", time: { idle: 1 } });
    },
    sendChildPrompt: async (i) => void rec.send.push(i),
    deleteSession: async (sid) => (rec.del.push(sid), sessions.delete(sid)),
    postSynthetic: async () => {},
    listMessages: async () => [],
    clearProgress: async () => {},
    openCommandWindows: () => [],
    abortSession: async () => {},
    sessionExists: async (sid) => sessions.has(sid),
    oc: {},
    projectActions: {
      forTask: async ({ directory }) => {
        rec.asked.push(directory);
        const entries = pages.get(directory) ?? [];
        return { entries, promptEntries: entries };
      },
    },
    pinKnowledgeSession: async (a) => (rec.pin.push(a), opts.pin(a)),
    ...opts.deps,
  };
  sessions.set(PROJ_SES, { id: PROJ_SES, directory: folders[MANTAUI], agent: "build" });
  sessions.set(LEAD_SES, { id: LEAD_SES, directory: leadHome, agent: "build" });
  const engine = createDelegateEngine(deps);
  world.sessions[PROJ_SES] = sessions.get(PROJ_SES);
  return Object.assign(engine, { _jobs: jobs, _rec: rec });
}

async function realFixture(opts, fixtureOptions = {}) {
  const holder = {};
  const f = await fixture({
    ...fixtureOptions,
    makeDelegate: (ctx) => {
      const o = opts(ctx);
      return (holder.d = realDelegate(ctx, o));
    },
  });
  return Object.assign(f, { d: holder.d });
}

test("through the real delegate: a cross-project handoff takes the TARGET project's action rules, folder, worktree and pin — never the asking conversation's", async () => {
  let git;
  const f = await realFixture((ctx) => ({ git: (git = new Set([ctx.folders[RONDA], ctx.folders[MANTAUI]])), pin: async () => ({ slug: RONDA }) }));
  try {
    await writeMemory(f);
    const r = await f.engine.handoff(hCall(f, { project: RONDA }));
    assert.equal(r.ok, true, JSON.stringify(r));
    const rec = f.d._rec;
    const job = f.d._jobs[0];
    // the project page is read for the TARGET folder only; its commands (not the asking project's) are denied and told to the task
    assert.deepEqual(rec.asked, [f.folders[RONDA]]);
    assert.deepEqual(job.projectPatterns, projectPatterns(RONDA_PAGE));
    const denies = bashDenies(rec.create[0].permission);
    assert.ok(denies.includes("make ronda-release"), "the target project's own deploy command is denied");
    assert.ok(!denies.some((d) => d.includes("mantaui-ship")), "the asking project's commands are not the rules of this task");
    assert.match(job.launch.text, /make ronda-release/);
    assert.doesNotMatch(job.launch.text, /mantaui-ship|MANTAUI-BRIEF|MANTAUI-RULE/);
    assert.match(job.launch.text, /RONDA-BRIEF/);
    // the worktree is cut in the target's repository, the child runs there, the pin is the target's, the result goes to the asking chat
    assert.equal(rec.addWorktree[0].cwd, f.folders[RONDA]);
    assert.equal(rec.move[0].directory, `/wt/${rec.addWorktree[0].name}`);
    assert.equal(job.parentDirectory, f.folders[RONDA]);
    assert.equal(job.parentSessionID, LEAD_SES);
    assert.deepEqual([job.project, job.startedFrom, job.knowledgeProject, job.isolation], [{ slug: RONDA, name: "Ronda" }, "lead-handoff", RONDA, "worktree"]);
    assert.equal(rec.pin.length, 1);
    assert.equal(rec.send.length, 1);
    assert.ok(git.has(f.folders[RONDA]));
  } finally {
    await f.cleanup();
  }
});

test("through the real delegate: a knowledge-pin refusal removes the record, child, window and worktree, takes back the seat it made, and returns the definite sentence", async () => {
  // permanent problems only: a passing one (no answer, an error) keeps the task waiting instead (delegateQueue.test.mjs, "notes: …")
  for (const pin of [async () => ({ slug: MANTAUI }), async () => { throw Object.assign(new Error("knowledge never started"), { permanent: true }); }]) {
    const f = await realFixture((ctx) => ({ git: new Set([ctx.folders[RONDA], ctx.folders[MANTAUI]]), pin }));
    try {
      const r = await f.engine.handoff(hCall(f, { project: RONDA }));
      refused(r, "Couldn't attach Ronda's notes to the task; nothing was sent to it");
      const rec = f.d._rec;
      assert.equal(f.d._jobs.length, 0, "no job record is kept");
      assert.equal(rec.send.length, 0, "nothing was sent to the task");
      assert.deepEqual(rec.del, [rec.create[0].id], "the child session is deleted");
      assert.equal(rec.kill.length, 1, "the window is closed");
      assert.deepEqual(rec.rmWorktree.map((w) => w.path), [`/wt/${rec.addWorktree[0].name}`], "the worktree is removed");
      assert.equal(await readFile(join(f.root, "dev", "seats", `${RONDA}.md`), "utf-8").catch(() => null), null, "the seat this launch made is taken back");
      await assert.rejects(readFile(join(f.root, ".fleet.json"), "utf-8"), /ENOENT/, "no launch is counted");
    } finally {
      await f.cleanup();
    }
  }
});

test("through the real delegate: a target folder that is not a git repository is edited in place — no worktree, still an editing task with the same grants, never read-only", async () => {
  const f = await realFixture((ctx) => ({ git: new Set([ctx.folders[MANTAUI]]), pin: async () => ({ slug: RONDA }) })); // Ronda is NOT a repository
  try {
    f.d._rec.asked.length = 0;
    const r = await f.engine.handoff(hCall(f, { project: RONDA }));
    assert.equal(r.ok, true, JSON.stringify(r));
    const rec = f.d._rec;
    const job = f.d._jobs[0];
    assert.equal(job.isolation, "worktree");
    assert.equal(job.worktree, null);
    assert.equal(job.branch, null);
    assert.equal(rec.addWorktree.length, 0, "no worktree is attempted for a folder that is not a repository");
    assert.ok(job.permission.some((r) => r.permission === "edit" && r.action === "allow") && job.permission.some((r) => r.permission === "bash" && r.action === "allow"), "it can edit and run commands");
    assert.equal(job.parentDirectory, f.folders[RONDA]);
    assert.deepEqual(rec.asked, [f.folders[RONDA]], "still the target's own page");
    assert.deepEqual([job.project, job.knowledgeProject], [{ slug: RONDA, name: "Ronda" }, RONDA]);
    // the same folder reached from the lead's own conversation behaves the same
    const again = await f.engine.handoff(hCall(f, { project: RONDA, title: "Brand board mockups, second look", brief: "A different piece of work in the same folder." })); // (the same work again would be refused as already running)
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(f.d._jobs.at(-1).isolation, "worktree");
  } finally {
    await f.cleanup();
  }
});

// ---- the same work is never started twice: the real handoff path, the real delegate ----

const asChatTurn = (f, sessionID, text) => (f.world.messages[sessionID] ??= []).push({ info: { id: `u${++seq}`, role: "user" }, parts: [{ type: "text", text }] });
const pinned = { slug: MANTAUI }; // what the knowledge pin answers: the project the launch is for
const dedupeFixture = () => realFixture((ctx) => ({ git: new Set([ctx.folders[RONDA], ctx.folders[MANTAUI]]), pin: async () => ({ slug: pinned.slug }) }));

test("the real handoff path: the same work 62 s later — another title, a changed chat excerpt — is refused as already running, with the code and the running job", async () => {
  const f = await dedupeFixture();
  try {
    asChatTurn(f, PROJ_SES, "first thing the user said");
    const first = await f.engine.handoff(hCall(f, { title: "Closed restaurants: send status + stamp", brief: "Send the status and stamp it." }, PROJ_SES));
    assert.equal(first.ok, true, JSON.stringify(first));
    asChatTurn(f, PROJ_SES, "something new said a minute later, so the dispatch prompt's chat excerpt is different now");
    const again = await f.engine.handoff(hCall(f, { title: "Send closed status (retry)", brief: "Send the status and stamp it." }, PROJ_SES));
    assert.deepEqual([again.ok, again.code, again.jobId], [false, "ALREADY_RUNNING", first.jobId], JSON.stringify(again));
    assert.match(again.error, new RegExp(`already running: Dev's "Closed restaurants: send status \\+ stamp" \\(${first.jobId}\\)`));
    assert.equal(f.d._jobs.length, 1, "no second job");
    assert.equal(f.d._rec.create.length, 1, "no second session");
  } finally { await f.cleanup(); }
});

test("the real handoff path: a chat in a sibling folder of the same project is refused too — the project is the resolved one, not the folder", async () => {
  const f = await dedupeFixture();
  try {
    const sibling = join(f.base, "projects", "mantaui-sibling-worktree");
    f.world.dirSlug.set(sibling, MANTAUI);
    f.world.sessions.ses_sibling = { id: "ses_sibling", directory: sibling };
    const first = await f.engine.handoff(hCall(f, { title: "Fix the palette", brief: "Make the palette darker." }, PROJ_SES));
    assert.equal(first.ok, true, JSON.stringify(first));
    const again = await f.engine.handoff(hCall(f, { title: "Fix the palette", brief: "Make the palette darker." }, "ses_sibling"));
    assert.deepEqual([again.ok, again.code, again.jobId], [false, "ALREADY_RUNNING", first.jobId], JSON.stringify(again));
  } finally { await f.cleanup(); }
});

test("the real handoff path: distinct work is started; the same TITLE with a different brief is refused (the stated rule), and the refusal says how to start it anyway", async () => {
  const f = await dedupeFixture();
  try {
    const first = await f.engine.handoff(hCall(f, { title: "Fix the palette", brief: "Make the palette darker." }, PROJ_SES));
    assert.equal(first.ok, true);
    assert.equal(f.d._jobs[0].requestedModel, "anthropic/claude-sonnet-5-5", "a hand-off naming no model passes the agent's");
    assert.equal((await f.engine.handoff(hCall(f, { title: "Rework the logo", brief: "Redraw the logo." }, PROJ_SES))).ok, true, "different title and brief");
    assert.equal((await f.engine.handoff(hCall(f, { agent: "architect", title: "Fix the palette", brief: "Make the palette darker." }, PROJ_SES))).ok, true, "another agent");
    const sameTitle = await f.engine.handoff(hCall(f, { title: "Fix the palette", brief: "A completely different brief about fonts." }, PROJ_SES));
    assert.equal(sameTitle.code, "ALREADY_RUNNING");
    assert.match(sameTitle.error, /give it a different title and brief/);
    // the same work in ANOTHER project is not a duplicate
    pinned.slug = RONDA;
    assert.equal((await f.engine.handoff(hCall(f, { project: RONDA, title: "Fix the palette", brief: "Make the palette darker." }))).ok, true);
  } finally { pinned.slug = MANTAUI; await f.cleanup(); }
});

// ---- the lead leads a job's session once the job has ended (through the real delegate: its own nesting rule is in the way) ----

const JOB_CHILD = "ses_job_child";
const jobRecord = (over) => ({
  id: "oldjob01",
  status: "done",
  origin: "delegate",
  completionOwner: "manta",
  engine: "v2",
  childSessionID: JOB_CHILD,
  parentSessionID: PROJ_SES,
  name: "earlier-task",
  launch: { text: "do it" },
  ...over,
});
async function withJobSession(status, fn) {
  const f = await realFixture((ctx) => ({ git: new Set([ctx.folders[RONDA], ctx.folders[MANTAUI]]), pin: async () => ({ slug: RONDA }) }));
  try {
    f.d._jobs.push(jobRecord({ status }));
    f.world.sessions[JOB_CHILD] = { id: JOB_CHILD, parentID: PROJ_SES, directory: f.folders[MANTAUI] }; // created under the chat that started it
    await fn(f);
  } finally {
    await f.cleanup();
  }
}

test("agent_handoff from a FINISHED job's session starts the task: neither the lead's rule nor the delegate's no-nesting rule refuses it", async () => {
  for (const status of ["done", "failed", "stopped"]) {
    await withJobSession(status, async (f) => {
      assert.equal(await f.engine.classifySession(JOB_CHILD), "led", status);
      const r = await f.engine.handoff(hCall(f, {}, JOB_CHILD));
      assert.equal(r.ok, true, `${status}: ${JSON.stringify(r)}`);
      const job = f.d._jobs.at(-1);
      assert.equal(job.parentSessionID, JOB_CHILD, "the result goes back to the finished job's session");
      assert.equal(job.parentDirectory, f.folders[MANTAUI]);
      assert.equal(f.d._jobs.length, 2);
      assert.equal((await f.engine.chatProjects(pCall(f, JOB_CHILD))).ok, true);
    });
  }
});

test("agent_handoff from a LIVE job's session (running or paused) is refused, and the delegate's nesting rule would refuse a running one too", async () => {
  for (const status of ["running", "paused"]) {
    await withJobSession(status, async (f) => {
      assert.equal(await f.engine.classifySession(JOB_CHILD), "not-led", status);
      refused(await f.engine.handoff(hCall(f, {}, JOB_CHILD)), "Only the lead can hand off work: this is a background task's session and the task is still running");
      assert.equal(f.d._jobs.length, 1, "nothing was started");
      assert.deepEqual(await f.engine.leadBrief(JOB_CHILD), { status: "ok", text: "", cache: false });
      if (status === "running") {
        const direct = await f.d.startJob({ model: "anthropic/claude-sonnet-5-5", parentSessionID: JOB_CHILD, parentDirectory: f.folders[MANTAUI], prompt: "x", name: "x", isolation: "none" });
        assert.equal(direct.ok, false);
        assert.match(direct.error, /cannot start another background job/, "the delegate's own rule holds for a running job");
      }
    });
  }
});

test("the delegate's jobSessionState: live while running or paused, ended once every record is terminal, none for no job's; memoryOnly never reads the store", async () => {
  await withJobSession("running", async (f) => {
    const d = f.d;
    assert.equal(await d.jobSessionState(JOB_CHILD), "live");
    d._jobs[0].status = "paused";
    assert.equal(await d.jobSessionState(JOB_CHILD), "live");
    d._jobs[0].status = "done";
    assert.equal(await d.jobSessionState(JOB_CHILD), "ended");
    d._jobs.push(jobRecord({ id: "newjob02", status: "running", attempt: 2 })); // a later round on the same session
    assert.equal(await d.jobSessionState(JOB_CHILD), "live", "a record still running for the session wins");
    d._jobs.length = 0;
    assert.equal(await d.jobSessionState(JOB_CHILD), "none");
    d._jobs.push(jobRecord({ origin: "observed", completionOwner: "opencode", status: "running" }));
    assert.equal(await d.jobSessionState(JOB_CHILD), "none", "a session Manta merely observes (a background subagent) is not a job's");
    // the live index answers without the store
    d._jobs.length = 0;
    const running = jobRecord({ status: "running" });
    d.liveness.ensure(running);
    assert.equal(await d.jobSessionState(JOB_CHILD, { memoryOnly: true }), "live");
    assert.equal(await d.jobSessionState("ses_other", { memoryOnly: true }), null, "not known live: ask again without the flag");
    assert.equal(await d.jobSessionState(JOB_CHILD), "live", "and without the flag too — still no record in the store, the index decides first");
  });
});

test("a handoff and its fix round pass the ask and sub-line to the task, and the answer says when it couldn't be tied", async () => {
  const f = await fixture();
  try {
    const r = await f.engine.handoff({ ...hCall(f, { project: RONDA }), ask: "ask_1", now: "Looking into it" });
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(started(f)[0].askRef, { ask: "ask_1", now: "Looking into it" });
    assert.equal("askNote" in r, false);
    f.world.records[0].status = "done";
    const round = await f.engine.handoff({ ...hCall(f, { continueJob: f.world.records[0].id }), now: "Fixing the review findings" });
    assert.equal(round.ok, true, round.error);
    assert.deepEqual(f.calls.continueJob[0].input.askRef, { ask: undefined, now: "Fixing the review findings" });
  } finally {
    await f.cleanup();
  }
});

// ---------------------------------------------------------------------------
// The secret tools of a handed-off task, through the function `agent_handoff` calls: the rules that reach the session, on the box
// and on a machine, and what the secrets code then gives that task.
// ---------------------------------------------------------------------------

/** The coordinator side over a fake link: the user's Freestyle account, which takes the RONDA project's tasks. */
function fakeMachines({ packFor = async () => undefined } = {}) {
  const submits = [];
  const remote = createRemoteJobs({
    link: {
      prepare: async () => ({ ready: true }),
      capacity: async () => ({ room: 1, machines: 0, spentUsd: 0 }),
      submit: async (s) => (submits.push(s), { ok: true, fresh: true }),
      holder: async () => null,
    },
    engine: () => ({}),
    settings: () => ({ enabled: true, projects: { [RONDA]: { setup: "true" } }, agents: "all", maxMachines: 3, dailyUsd: 30 }),
    home: "/home/me",
    projectOf: async () => RONDA,
    author: async () => ({ name: "n", email: "e@x" }),
    git: async () => "",
    loginFor: async () => ({ token: "box-login" }),
    packFor,
    log: () => {},
    onLoginChange: () => {},
    liveRuns: async () => [],
    keyOfSession: async () => null,
  });
  return { remote, submits };
}

const SECRET_PERMISSIONS = ["secrets_list", "secrets_provide"];
const CLAUDE = { providerID: "anthropic", id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" };
const stored = (project, key, value) => ({ id: `reg:${project}:${key}`, key, value, scope: "project", project, registered: true, hint: "", updatedAt: 1 });
const SECRETS = [
  stored(RONDA, "OWN_TOKEN", "own-value"),
  stored(MANTAUI, "OTHER_TOKEN", "other-value"),
  { id: "shared:EVERY", key: "EVERY", value: "shared-value", scope: "shared", project: null, hint: "", updatedAt: 1 },
];

/**
 * A handoff to Dev in RONDA over the real agents and job engines. `trust`: the box's approval setting; `edit`: the grants the user
 * leaves on the approval card. → the fixture, the answer, the task's record and the rules that reached its session.
 */
async function handedOff(t, { trust = true, machine = false, edit, before, deps = {}, machines = fakeMachines(), start } = {}) {
  const approvals = [];
  const holder = {};
  const f = await realFixture(
    (ctx) => ({
      git: new Set([ctx.folders[RONDA], ctx.folders[MANTAUI]]),
      pin: async () => ({ slug: RONDA }),
      deps: {
        ...(machine ? { remote: machines.remote, resolveJobBase: async () => ({ ref: "origin/main", sha: "a".repeat(40), source: "remote" }) } : {}),
        listModels: async () => [CLAUDE],
        autonomyPolicy: async () => MODES.balanced,
        publish: (e) => {
          if (e.kind !== "delegate.approval.requested") return;
          approvals.push(e.payload);
          queueMicrotask(() => holder.d.approve(e.payload.id, edit));
        },
        ...deps,
      },
    }),
    { chatAutoAllow: trust },
  );
  holder.d = f.d;
  t.after(f.cleanup);
  before?.(f.d);
  const call = hCall(f, { project: RONDA, ...(machine ? { model: `${CLAUDE.providerID}/${CLAUDE.id}` } : {}) });
  const res = start ? await start(f) : await f.engine.handoff(call);
  if (!start) assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(approvals.length, trust ? 0 : 1, "the user is asked exactly when trust mode is off");
  const reached = () => {
    if (!machine) return f.d._rec.create.at(-1).permission.filter((r) => r.action === "allow").map((r) => r.permission);
    return machines.submits.at(-1).params.session.ruleset.filter((r) => r.effect === "allow").map((r) => r.action);
  };
  return { f, res, machines, reached, job: () => f.d._jobs.find((j) => j.id === res.jobId) };
}

/** The box's secrets code, reading the task records of `f`'s job engine. */
async function secretsOf(t, f) {
  const dir = await mkdtemp(join(tmpdir(), "handoff-secrets-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const records = () => f.d._jobs;
  const access = createSecretAccess({
    projectScope: (sid) => f.engine.projectScope(sid),
    taskScope: (task) => f.engine.taskScope(task),
    taskProject: (job) => f.engine.taskProject(job),
    listWorkspaces: async () => [],
    configGet: async () => ({ projects: [] }),
    registry: { lookup: async () => null, list: async () => [], removed: async () => [] },
    readSession: async () => ({ state: "missing" }),
    isJob: async () => true,
    taskOfSession: async (sid) => records().findLast((j) => j.childSessionID === sid) ?? null,
    taskOfRun: async (runKey) => records().findLast((j) => j.place?.key === runKey) ?? null,
    load: () => structuredClone(SECRETS),
    save: async () => {},
    dir,
    home: f.home,
    warn: () => {},
  });
  return { access, dir };
}

for (const trust of [true, false]) {
  for (const machine of [false, true]) {
    test(`a handoff with trust mode ${trust ? "on" : "off"}, to ${machine ? "a machine" : "the box"}: the task has the secret tools, its own project's and the shared secrets, no other project's`, async (t) => {
      const { f, reached, job } = await handedOff(t, { trust, machine });
      const record = job();
      assert.equal(record.place?.on === "machine", machine, "it runs where it should");
      for (const tool of SECRET_PERMISSIONS) assert.ok(reached().includes(tool), `${tool} is allowed in the session's rules`);
      assert.equal(record.secretTools, true);
      // no file of the project's is opened to it by name: it is given copies of its own
      assert.equal(record.projectSecrets, undefined);

      const { access, dir } = await secretsOf(t, f);
      const sessionID = record.childSessionID;
      const listed = (await access.list({ sessionID, byDirectory: true, offBox: machine })).map((s) => s.key);
      assert.deepEqual(listed.sort(), ["EVERY", "OWN_TOKEN"]);
      const other = await access.provide({ key: "OTHER_TOKEN", sessionID, byDirectory: true, offBox: machine });
      assert.equal(other.ok, false, "another project's secret is refused");
      for (const [key, value] of [["OWN_TOKEN", "own-value"], ["EVERY", "shared-value"]]) {
        const given = await access.provide({ key, sessionID, byDirectory: true, offBox: machine });
        assert.equal(given.ok, true, JSON.stringify(given));
        if (!machine) assert.equal(await readFile(given.path, "utf8"), value);
      }
      if (machine) {
        const of = (key) => access.machineFiles({ runKey: record.place.key, sessionID, projectId: RONDA, key });
        assert.deepEqual(await of("OWN_TOKEN"), [{ path: `sessions/${sessionID}/.project/OWN_TOKEN`, value: "own-value" }]);
        assert.deepEqual(await of("EVERY"), [{ path: "EVERY", value: "shared-value" }]);
        await assert.rejects(of("OTHER_TOKEN"), /No secret named/);
        assert.deepEqual(await readdir(dir), [], "nothing is written on the box for a machine");
      }
    });
  }
}

test("a handoff whose grants the user left without a shell on the approval card gets no secret tools", async (t) => {
  const { reached, job } = await handedOff(t, { trust: false, edit: [{ permission: "read", pattern: "**" }] });
  for (const tool of SECRET_PERMISSIONS) assert.ok(!reached().includes(tool), tool);
  assert.equal(job().secretTools, undefined);
});

// a box with no free slot: the handoff waits and the box starts it from what the record kept. `old`: a record queued by the server
// before this change, which kept no word of the secret tools
for (const old of [false, true]) {
  test(`a handoff that waited for a free slot${old ? ", queued before the update," : ""} starts with the secret tools`, async (t) => {
    const busy = Array.from({ length: DEFAULT_MAX_RUNNING_JOBS }, (_, i) => ({ id: `box${i}`, name: `box ${i}`, status: "running", origin: "delegate", launchState: "running", parentSessionID: "ses_other", childSessionID: `ses_box${i}`, completionOwner: "manta", engine: "v2" }));
    const { f, res, reached, job } = await handedOff(t, { before: (d) => d._jobs.push(...busy) });
    assert.equal(res.queued, true, JSON.stringify(res));
    f.d._jobs.splice(0, busy.length);
    if (old) delete job().queued.input.secretTools;
    f.d.setQueueRestorer(f.engine.restoreQueuedInput);
    await f.d.startQueued();
    for (const tool of SECRET_PERMISSIONS) assert.ok(reached().includes(tool), tool);
    assert.equal(job().secretTools, true);
  });
}

// More skill files than a pack holds: they travel as their own snapshot, so none is in the pack. The launch is the real one; the
// pack is built from what it sends the link, as the link does (coordinator/link/client.mjs). `agent_handoff` carries no
// attached file: the user's @mention is the launch that does.
for (const mention of [false, true]) {
  test(`600 skill files don't push out a script or an attached file: ${mention ? "an @mention with a file" : "a handoff"}`, async (t) => {
    let home;
    const machines = fakeMachines({ packFor: async () => ({ home, agent: "dev", seat: `${MANTAUI}.md` }) });
    const attached = ".manta-uploads/sample/notes/release-notes.txt";
    const script = ".local/bin/sample-check";
    const start = async (f) => {
      home = f.home;
      const put = async (path, text, mode) => {
        await mkdir(join(home, path, ".."), { recursive: true });
        await writeFile(join(home, path), text, { mode });
      };
      await writeMemory(f);
      // an @mention names no model: the agent's own decides whether a machine takes the task
      const agentFile = join(f.root, "dev", "agent.md");
      await writeFile(agentFile, (await readFile(agentFile, "utf-8")).replace(/^model: .*$/m, `model: ${CLAUDE.providerID}/${CLAUDE.id}`));
      for (let i = 0; i < 600; i++) await put(`.claude/skills/s${String(i).padStart(3, "0")}/SKILL.md`, `skill ${i}\n`);
      await put(script, "#!/bin/sh\necho checked\n", 0o755);
      await put(attached, "Release notes.\n");
      if (!mention) return f.engine.handoff(hCall(f, { project: RONDA, model: `${CLAUDE.providerID}/${CLAUDE.id}` }));
      return f.engine.dispatch({ sessionId: PROJ_SES, directory: f.folders[MANTAUI], slug: "dev", text: "Check the notes.", attachedFiles: [join(home, attached)] });
    };
    await handedOff(t, { machine: true, machines, start });
    assert.equal(machines.submits.length, 1, "the task runs on a machine");
    const { pack, skipped } = await buildPack({ ...machines.submits[0].packSources, store: { tx: (fn) => fn(), putBlob: () => {} }, scanner: createSecretScanner({ secretValues: () => [] }), secretValues: () => [] });
    const sent = new Set(pack.map((p) => p.path));
    for (const path of [".manta/agents/dev/agent.md", `.manta/agents/dev/seats/${MANTAUI}.md`, script, ...(mention ? [attached] : [])]) assert.ok(sent.has(path), `${path} is sent`);
    assert.deepEqual(pack.filter((p) => p.path.startsWith(".claude/skills/")), [], "skills are not in the pack");
    assert.deepEqual(skipped, []);
  });
}

test("a follow-up of a handed-off task keeps the secret tools", async (t) => {
  const { f, job } = await handedOff(t);
  const first = job();
  Object.assign(f.d._jobs[0], { status: "done", finishedAt: 1_700_000_000_000 });
  const res = await f.engine.handoff(hCall(f, { project: RONDA, continueJob: first.id, brief: "Now the dark one too." }));
  assert.equal(res.ok, true, JSON.stringify(res));
  const next = f.d._jobs.find((j) => j.id === res.jobId);
  assert.equal(next.secretTools, true);
  for (const tool of SECRET_PERMISSIONS) assert.ok(next.permission.some((r) => r.permission === tool && r.action === "allow"), tool);
});

// ---------------------------------------------------------------------------
// Files the user attached in the chat that hands off: listed for the task only when the brief names their exact path.
// ---------------------------------------------------------------------------

/** A history holding the user's messages of each session: `{ [sessionID]: [messageData] }`. */
async function history(t, bySession) {
  const messages = Object.entries(bySession).flatMap(([sessionId, list]) =>
    list.map((data, i) => ({ id: `msg_${sessionId}_${i}`, sessionId, timeCreated: i + 1, v2: { type: "user", data } })));
  const fixture = await createFixtureDb({ sessions: Object.keys(bySession).map((id) => ({ id })), messages });
  t.after(() => fixture.close());
  return fixture;
}

/** The three ways a message records an attached file (promptAttachments.mjs, and the file OpenCode keeps of an inline one). */
const attachedAs = {
  note: (path) => ({ text: withAttachedFiles("here", [{ path, mime: "text/csv", bytes: 9 }]) }),
  noteFile: (path) => ({ text: "go", files: [{ name: "manta-attached-files.txt", data: attachedFilesNoteFile([{ path, mime: "text/csv", bytes: 9 }]).uri.split(",")[1], source: { type: "inline" } }] }),
  inline: (path) => ({ text: "look", files: [{ name: "a.png", mime: "image/png", data: "aGk=", source: { type: "uri", uri: `file://${path}` } }] }),
};

const upload = async (path, text) => {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, text);
  return path;
};

/** What the machine is sent of `submit`'s listed files. */
async function sentFiles(submit, home) {
  const blobs = new Map();
  const { pack, skipped } = await buildPack({ ...submit.packSources, home, store: { tx: (fn) => fn(), putBlob: (sha, data) => blobs.set(sha, data) }, scanner: createSecretScanner({ secretValues: () => [] }), secretValues: () => [] });
  return { files: Object.fromEntries(pack.filter((p) => p.path.startsWith(".manta-uploads/")).map((p) => [join(home, p.path), blobs.get(p.sha256).toString()])), skipped };
}

for (const [how, record] of Object.entries(attachedAs)) {
  test(`a handed-off task on a machine gets the file the user attached (${how}) and the brief names, at the same path`, async (t) => {
    const path = await upload(join(uploadRoot(), "p", "kept", "ses_x", `${how}-1`, "my data.csv"), `made-up ${how}\n`);
    const home = dirname(uploadRoot());
    const machines = fakeMachines({ packFor: async () => ({ home, agent: "dev", seat: `${MANTAUI}.md` }) });
    const db = await history(t, { [LEAD_SES]: [record(path)] });
    await withFixtureDb(db, async () => {
      await handedOff(t, { machine: true, machines, start: (f) => f.engine.handoff(hCall(f, { project: RONDA, model: `${CLAUDE.providerID}/${CLAUDE.id}`, brief: `Read ${path}.` })) });
    });
    assert.deepEqual((await sentFiles(machines.submits[0], home)).files, { [path]: `made-up ${how}\n` });
  });
}

test("a handed-off task on the box lists only what was attached here and named: not another conversation's, not a path only written, not one outside uploads", async (t) => {
  const mine = join(uploadRoot(), "p", "1700000000", "mine.txt");
  const unnamed = join(uploadRoot(), "p", "1700000000", "unnamed.txt");
  const theirs = join(uploadRoot(), "p", "1700000000", "theirs.txt");
  const written = join(uploadRoot(), "p", "1700000000", "written.txt");
  const longer = join(uploadRoot(), "p", "1700000000", "notes.txt");
  const outside = "/tmp/made-up/elsewhere.txt";
  const db = await history(t, {
    [LEAD_SES]: [attachedAs.inline(mine), attachedAs.inline(unnamed), attachedAs.inline(outside), attachedAs.inline(longer), { text: `typed: ${written}` }],
    [PROJ_SES]: [attachedAs.note(theirs)],
  });
  await withFixtureDb(db, async () => {
    const brief = `Read ${mine}, ${theirs}, ${written}, ${outside} and ${longer}.bak`;
    const { job, reached } = await handedOff(t, { start: (f) => f.engine.handoff(hCall(f, { project: RONDA, brief })) });
    assert.deepEqual(job().attachedFiles, [mine]);
    // the box's task may open it: its rules allow any folder outside its worktree
    assert.ok(reached().includes("external_directory") && reached().includes("read"));
  });
});

test("a chat continued by a handoff counts as the same conversation", async (t) => {
  const path = join(uploadRoot(), "p", "kept", "ses_old", "1-2", "a.csv");
  const db = await history(t, { ses_old: [attachedAs.note(path)], [LEAD_SES]: [{ text: "continue" }] });
  await withFixtureDb(db, async () => {
    const { job } = await handedOff(t, { deps: { replacementChain: (sid) => [sid, "ses_old"] }, start: (f) => f.engine.handoff(hCall(f, { project: RONDA, brief: `Read ${path}` })) });
    assert.deepEqual(job().attachedFiles, [path]);
  });
});

for (const via of ["continueJob", "delegate_send"]) {
  test(`a follow-up (${via}) naming a newly attached file sends it, beside the ones the task had`, async (t) => {
    const first = join(uploadRoot(), "p", "kept", "ses_x", "3-4", "first.csv");
    const later = join(uploadRoot(), "p", "kept", "ses_x", "5-6", "later.csv");
    const db = await history(t, { [LEAD_SES]: [attachedAs.note(first), attachedAs.note(later)] });
    await withFixtureDb(db, async () => {
      const { f, job } = await handedOff(t, { start: (f) => f.engine.handoff(hCall(f, { project: RONDA, brief: `Read ${first}` })) });
      const old = job();
      Object.assign(f.d._jobs[0], { status: "done", finishedAt: 1_700_000_000_000 });
      const brief = `Now ${later} too.`;
      const res = via === "continueJob"
        ? await f.engine.handoff(hCall(f, { project: RONDA, continueJob: old.id, brief }))
        : await f.d.continueJob(old.id, { prompt: brief, sessionID: LEAD_SES });
      assert.equal(res.ok, true, JSON.stringify(res));
      const next = f.d._jobs.find((j) => j.id === (res.jobId ?? res.job.id));
      assert.deepEqual(next.attachedFiles, [first, later]);
    });
  });
}

test("a history that can't be read does not fail the launch", async (t) => {
  const path = join(uploadRoot(), "p", "1", "a.txt");
  const prev = process.env.MANTA_OPENCODE_DB;
  process.env.MANTA_OPENCODE_DB = join(uploadRoot(), "no-such.db");
  _resetDbHandle();
  t.after(() => (prev === undefined ? delete process.env.MANTA_OPENCODE_DB : (process.env.MANTA_OPENCODE_DB = prev), _resetDbHandle()));
  const warned = t.mock.method(console, "warn", () => {});
  const { job } = await handedOff(t, { start: (f) => f.engine.handoff(hCall(f, { project: RONDA, brief: `Read ${path}` })) });
  assert.ok(job(), "the task started");
  assert.equal(job().attachedFiles, undefined);
  assert.ok(warned.mock.calls.some((c) => String(c.arguments[0]).includes("attached files")));
});
