// `agent_handoff` names the project a task runs in (the lead's own conversation lives in Manta's folders, where nothing may run; a task
// may also be handed to another project than the chat's): the same folder verification as an agent's own start (`usableFolder`), the
// requested project's seat / learned rules / knowledge pin, the record that places the task in that project, continueJob that keeps the
// stored project, and `agent_projects` for the lead. Fakes for opencode, the delegate and the project registry; real folders; nothing live.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, symlink, rm, cp, realpath } from "node:fs/promises";
import fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentsEngine, HANDOFF_NEEDS_PROJECT, OWN_CHAT_ONLY } from "./agents.mjs";
import { MODES } from "../shared/autonomyShared.mjs";
import { renderLearned } from "./agentLearning.mjs";
import { fakeConfigWriter } from "./fixtures/agentConfigFake.mjs";

const REAL_TEMPLATES = fileURLToPath(new URL("./agentTemplates", import.meta.url));
const AGENT = (name, isolation = "worktree") => `---\nname: ${name}\ndescription: Does ${name} things.\nisolation: ${isolation}\n---\nYou are ${name}.\n`;

const LEAD_SES = "ses_lead"; // Manta's own conversation (its folder is ~/.manta/agents/manta/home)
const PROJ_SES = "ses_mantaui"; // an ordinary chat in the MantaUI project
const RONDA = "ronda-0f9e8d7c6b";
const MANTAUI = "mantaui-1a2b3c4d5e";
const ATLAS = "atlas-2233445566";

async function fixture() {
  const base = await mkdtemp(join(tmpdir(), "agents-handoff-project-"));
  const home = join(base, "home");
  const root = join(home, ".manta", "agents"); // where the box keeps them: inside Manta's own folders
  const templatesDir = join(base, "templates");
  await mkdir(root, { recursive: true });
  await mkdir(join(templatesDir, "dev"), { recursive: true });
  await writeFile(join(templatesDir, "dev", "agent.md"), AGENT("Dev"));
  for (const t of ["manta", "architect"]) await cp(join(REAL_TEMPLATES, t), join(templatesDir, t), { recursive: true });
  const folders = {};
  for (const [slug, dir] of [[RONDA, "ronda"], [MANTAUI, "mantaui"], [ATLAS, "atlas"]]) {
    await mkdir(join(base, "projects", dir), { recursive: true });
    folders[slug] = await realpath(join(base, "projects", dir));
  }
  const world = {
    projects: new Map([
      [RONDA, { slug: RONDA, displayName: "Ronda", paths: [folders[RONDA]] }],
      [MANTAUI, { slug: MANTAUI, displayName: "MantaUI", paths: [folders[MANTAUI]] }],
    ]),
    dirSlug: new Map(Object.entries(folders).map(([slug, dir]) => [dir, slug])),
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
  const delegate = {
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
  const config = { cfg: { agent: {} }, edits: [], reloads: 0 };
  const engine = createAgentsEngine({
    root,
    home,
    templatesDir,
    fs: recordingFs,
    isGitRepo: async () => true,
    editConfig: fakeConfigWriter(config),
    reload: async () => ({ ok: true, reloaded: true }),
    log: { warn: () => {} },
    retryDelayMs: 0,
    oc: {
      listMessages: async (sid) => world.messages[sid] ?? [],
      readSession: async (sid) => (world.sessions[sid] ? { state: "found", session: world.sessions[sid] } : { state: "missing" }),
      sessionExists: async (id) => !!world.sessions[id],
      listQuestions: async () => [],
    },
    delegate,
    tmux: { listProjects: async () => [], newWindow: async () => ({ windowIndex: 3 }), newSession: async () => ({ windowIndex: 0 }), restampSessionId: async () => {} },
    registry: {
      identify: async (d) => (world.dirSlug.has(d) ? { slug: world.dirSlug.get(d) } : null),
      list: async () => [...world.projects.values()].map((p) => ({ ...p, paths: [...p.paths] })),
      get: async (slug) => (world.projects.has(slug) ? { ...world.projects.get(slug), paths: [...world.projects.get(slug).paths] } : null),
      lookup: async (d) => (world.dirSlug.has(d) ? { slug: world.dirSlug.get(d) } : null),
    },
    isManagedSession: async () => false,
    isCtoSessionStrict: async () => false,
    configGet: async () => ({ chatAutoAllow: true }),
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
  const input = Object.fromEntries(["agent", "title", "brief", "project", "continueJob"].filter((k) => body[k] !== undefined).map((k) => [k, body[k]]));
  (f.world.messages[sessionID] ??= []).push({
    info: { id: body.messageID, role: "assistant", agent: "build" },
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
      refused(await f.engine.handoff(hCall(f, { project }, PROJ_SES)), text);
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

test("a project chat handing off to ANOTHER project: it runs there with that project's context; the result returns to the asking chat", async () => {
  const f = await fixture();
  try {
    await writeMemory(f);
    const r = await f.engine.handoff(hCall(f, { project: RONDA }, PROJ_SES));
    assert.equal(r.ok, true, JSON.stringify(r));
    const input = started(f)[0];
    assert.equal(input.parentDirectory, f.folders[RONDA]);
    assert.equal(input.parentSessionID, PROJ_SES);
    assert.deepEqual(input.project, { slug: RONDA, name: "Ronda" });
    assert.equal(input.startedFrom, "lead-handoff");
    assert.equal(input.knowledgeProject, RONDA);
    assert.equal(input.requestedBy, "manta", "Fleet reads 'asked by Manta' and the chat it was asked in");
    assert.match(input.prompt, /RONDA-BRIEF/);
    assert.match(input.prompt, /RONDA-RULE/);
    assert.doesNotMatch(input.prompt, /MANTAUI-BRIEF|MANTAUI-RULE/, "nothing of the asking chat's own project");
    assert.deepEqual(f.world.records[0].project, { slug: RONDA, name: "Ronda" });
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
    refused(await f.engine.handoff(hCall(f, { continueJob: first.jobId, project: RONDA }, PROJ_SES)), "That task is in another project; continue it there or start a new task");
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
      assert.deepEqual(r.projects.map((p) => p.id).sort(), [MANTAUI, RONDA].sort());
      assert.ok(r.projects.every((p) => p.seated === false && p.brief === ""), "a lead has no seats");
      assert.equal(r.projects.find((p) => p.id === RONDA).folder, f.folders[RONDA]);
    }
  } finally {
    await f.cleanup();
  }
});

test("agent_projects is still refused in a session nobody leads, and agent_start_task stays an agent's own", async () => {
  const f = await fixture();
  try {
    f.world.sessions.ses_unknown = undefined;
    refused(await f.engine.chatProjects(pCall(f, "ses_unknown")), OWN_CHAT_ONLY);
    f.world.sessions.ses_child = { id: "ses_child", parentID: LEAD_SES, directory: "/wt/x" };
    refused(await f.engine.chatProjects(pCall(f, "ses_child")), OWN_CHAT_ONLY);
    const n = ++seq;
    const b = { sessionID: LEAD_SES, messageID: `msg_${n}`, callID: `call_${n}`, project: RONDA, title: "t", brief: "b" };
    (f.world.messages[LEAD_SES] ??= []).push({ info: { id: b.messageID, role: "assistant", agent: "build" }, parts: [{ type: "tool", tool: "agent_start_task", callID: b.callID, state: { status: "running", input: { project: RONDA, title: "t", brief: "b" } } }] });
    refused(await f.engine.chatStart(b), OWN_CHAT_ONLY);
    nothingStarted(f);
  } finally {
    await f.cleanup();
  }
});

test("the lead's mechanics say: a task runs in this chat's project unless you name another; in your own conversation name one", async () => {
  const f = await fixture();
  try {
    const brief = await f.engine.leadBrief(PROJ_SES);
    assert.equal(brief.status, "ok");
    assert.match(brief.text, /runs in the project of this chat unless you name another with `project`/);
    assert.match(brief.text, /in your own conversation you must name one/);
    assert.match(brief.text, /agent_projects/);
  } finally {
    await f.cleanup();
  }
});
