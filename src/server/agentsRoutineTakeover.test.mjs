// A routine run's chat is marked internal, so the lead never leads it while the run works. Once the run is over and the user has
// written in that chat it is the user's own conversation: Manta leads it, `agent_handoff` and `agent_projects` work there. Everything else
// internal (trials, forge descriptions, job children, the CTO conversation, subagents) stays not led. Fakes for opencode, the delegate,
// the project registry and the routines engine; real folders; nothing live.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, cp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentsEngine, OWN_CHAT_ONLY } from "./agents.mjs";
import { MODES } from "../shared/autonomyShared.mjs";
import { fakeConfigWriter } from "./fixtures/agentConfigFake.mjs";

const REAL_TEMPLATES = fileURLToPath(new URL("./agentTemplates", import.meta.url));
const AGENT = (name) => `---\nname: ${name}\ndescription: Does ${name} things.\nisolation: worktree\n---\nYou are ${name}.\n`;

const RUN_SES = "ses_routine_run";
const RUN_ID = "de207dfc9f";
const ROUTINE_ID = "7c14e051";
const RONDA = "ronda-0f9e8d7c6b";
const ENDED_AT = 10_000;
const OPENING = "You are running the scheduled routine ronda #549 MCP tool errors. Do the check, then call routine_report.";

const user = (id, text, created) => ({ id, type: "user", text, time: { created } });

const NOT_LEAD = "Only the lead can hand off work";
const live = (why) => `${NOT_LEAD}: ${why}`;

async function fixture() {
  const base = await mkdtemp(join(tmpdir(), "agents-routine-takeover-"));
  const home = join(base, "home");
  const root = join(home, ".manta", "agents");
  const templatesDir = join(base, "templates");
  await mkdir(root, { recursive: true });
  await mkdir(join(templatesDir, "dev"), { recursive: true });
  await writeFile(join(templatesDir, "dev", "agent.md"), AGENT("Dev"));
  for (const t of ["manta", "architect"]) await cp(join(REAL_TEMPLATES, t), join(templatesDir, t), { recursive: true });
  await mkdir(join(base, "projects", "ronda"), { recursive: true });
  const rondaDir = await realpath(join(base, "projects", "ronda"));
  const world = {
    messages: {},
    sessions: { [RUN_SES]: { id: RUN_SES, directory: rondaDir, metadata: { manta: { internal: true, routineId: ROUTINE_ID, runId: RUN_ID } } } },
    // what the routines engine knows about each run, and what its session holds as user records
    runs: { [RUN_ID]: { status: "done", ended: true, endedAt: ENDED_AT, sessionID: RUN_SES } },
    users: { [RUN_SES]: [user("u1", OPENING, 1_000), user("u2", "Move the ronda work to the Manta agents.", 20_000)] },
    // who authored a message (the box's prompt-origin record): only the composer's send is `user`; everything else has another origin or none
    origins: new Map([["u2", { origin: "user", sessionID: RUN_SES }]]),
    factsThrow: false,
    usersThrow: false,
    originsThrow: false,
    managed: false,
    records: [],
    seq: 0,
  };
  const calls = { startJob: [], startApproval: [] };
  const register = (input) => {
    const job = { id: `job${++world.seq}`, status: "running", launchState: "running", specialist: true, ...Object.fromEntries(["parentSessionID", "parentDirectory", "agent", "project", "startedFrom"].filter((k) => input[k] !== undefined).map((k) => [k, input[k]])) };
    world.records.push(job);
    return { ok: true, job };
  };
  const delegate = {
    startJob: async (i) => (calls.startJob.push(i), register(i)),
    startJobWithApproval: async (i) => (calls.startApproval.push(i), register(i)),
    continueJob: async () => ({ ok: false }),
    loadRecords: async () => world.records.map((j) => structuredClone(j)),
    loadRecordsStrict: async () => world.records.map((j) => structuredClone(j)),
    settleSeat: async () => ({ ok: true }),
  };
  const config = { cfg: { agent: {} }, edits: [], reloads: 0 };
  const engine = createAgentsEngine({
    root,
    home,
    templatesDir,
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
      listRawTimeline: async (sid, opts) => {
        assert.equal(opts?.type, "user", "only the user's own records are read");
        if (world.usersThrow) throw new Error("timeline unreadable");
        return world.users[sid] ?? [];
      },
    },
    routines: {
      runFacts: async (runId) => {
        if (world.factsThrow) throw new Error("routines store unreadable");
        return world.runs[runId] ?? null;
      },
    },
    readPromptOrigin: (messageID) => {
      if (world.originsThrow) throw new Error("the prompt-origin store is unavailable");
      return world.origins.get(messageID) ?? null;
    },
    delegate,
    tmux: { listProjects: async () => [], newWindow: async () => ({ windowIndex: 3 }), newSession: async () => ({ windowIndex: 0 }), restampSessionId: async () => {} },
    registry: {
      identify: async (d) => (d === rondaDir ? { slug: RONDA } : null),
      list: async () => [{ slug: RONDA, displayName: "Ronda", paths: [rondaDir] }],
      get: async (slug) => (slug === RONDA ? { slug: RONDA, displayName: "Ronda", paths: [rondaDir] } : null),
      lookup: async (d) => (d === rondaDir ? { slug: RONDA } : null),
    },
    isManagedSession: async () => world.managed,
    isCtoSessionStrict: async () => false,
    configGet: async () => ({ chatAutoAllow: true }),
    autonomyPolicy: async () => MODES.balanced,
    listApprovedModels: async () => ["anthropic/claude-sonnet-5-5"],
    syncState: { refreshNow: async () => {} },
  });
  await engine.init();
  return { base, engine, world, calls, rondaDir, cleanup: () => rm(base, { recursive: true, force: true }) };
}

let seq = 0;
function hCall(f, sessionID = RUN_SES) {
  const n = ++seq;
  const body = { sessionID, messageID: `msg_${n}`, callID: `call_${n}`, agent: "dev", title: "Ronda MCP errors", brief: "Look at the ronda MCP tool errors." };
  const input = { agent: body.agent, title: body.title, brief: body.brief };
  (f.world.messages[sessionID] ??= []).push({ info: { id: body.messageID, role: "assistant", agent: "build" }, parts: [{ type: "tool", tool: "agent_handoff", callID: body.callID, state: { status: "running", input } }] });
  return body;
}
function pCall(f, sessionID = RUN_SES) {
  const n = ++seq;
  (f.world.messages[sessionID] ??= []).push({ info: { id: `msg_${n}`, role: "assistant", agent: "build" }, parts: [{ type: "tool", tool: "agent_projects", callID: `call_${n}`, state: { status: "running", input: {} } }] });
  return { sessionID, messageID: `msg_${n}`, callID: `call_${n}` };
}
const started = (f) => [...f.calls.startJob, ...f.calls.startApproval];

test("a finished run's chat where the user has written is led: agent_handoff and agent_projects work in it", async () => {
  const f = await fixture();
  try {
    assert.equal(await f.engine.classifySession(RUN_SES), "led");
    const handed = await f.engine.handoff(hCall(f));
    assert.equal(handed.ok, true, JSON.stringify(handed));
    assert.equal(started(f).length, 1);
    assert.equal(started(f)[0].parentSessionID, RUN_SES, "the result comes back to this chat");
    assert.equal(started(f)[0].parentDirectory, f.rondaDir);
    const listed = await f.engine.chatProjects(pCall(f));
    assert.equal(listed.ok, true, JSON.stringify(listed));
    assert.deepEqual(listed.projects.map((p) => p.id), [RONDA]);
    assert.equal(listed.seats, false);
    const brief = await f.engine.leadBrief(RUN_SES);
    assert.equal(brief.status, "ok");
    assert.notEqual(brief.text, "", "Manta's brief reaches the chat it now leads");
  } finally {
    await f.cleanup();
  }
});

test("every ended state counts: done, failed, timed out, cancelled, skipped", async () => {
  const f = await fixture();
  try {
    for (const status of ["done", "failed", "timed_out", "cancelled", "skipped"]) {
      f.world.runs[RUN_ID] = { ...f.world.runs[RUN_ID], status, ended: true };
      assert.equal(await f.engine.classifySession(RUN_SES), "led", status);
    }
  } finally {
    await f.cleanup();
  }
});

test("a run that is still going is not led, however much the user has written; both tools say why", async () => {
  const f = await fixture();
  try {
    for (const status of ["queued", "running", "needs_input"]) {
      f.world.runs[RUN_ID] = { status, ended: false, endedAt: null, sessionID: RUN_SES };
      assert.equal(await f.engine.classifySession(RUN_SES), "not-led", status);
      assert.deepEqual(await f.engine.handoff(hCall(f)), { ok: false, error: live("this is a routine run's chat and the run is still going") }, status);
      assert.deepEqual(await f.engine.chatProjects(pCall(f)), { ok: false, error: `${OWN_CHAT_ONLY}: this is a routine run's chat and the run is still going` }, status);
    }
    assert.equal(started(f).length, 0);
  } finally {
    await f.cleanup();
  }
});

test("a finished run nobody has written in is not led — a message after the end counts only with a recorded user origin", async () => {
  const f = await fixture();
  try {
    const why = "this is a routine run's chat; Manta leads it once the run has ended and you have written in it yourself";
    // only the opening prompt, sent before the run ended
    f.world.users[RUN_SES] = [user("u1", OPENING, 1_000)];
    assert.equal(await f.engine.classifySession(RUN_SES), "not-led");
    assert.deepEqual(await f.engine.handoff(hCall(f)), { ok: false, error: live(why) });
    // a person's message written while the run was still going is not a message after the end
    f.world.origins.set("u3", { origin: "user", sessionID: RUN_SES });
    f.world.users[RUN_SES] = [user("u1", OPENING, 1_000), user("u3", "keep it short", 9_999)];
    assert.equal(await f.engine.classifySession(RUN_SES), "not-led");
    // a message after the end with NO origin record at all (an older message, or a sender that records nothing) is not the person's
    f.world.users[RUN_SES] = [user("u1", OPENING, 1_000), user("u4", "hello", 20_000)];
    assert.equal(await f.engine.classifySession(RUN_SES), "not-led");
    // a user record written for the same message id in ANOTHER session proves nothing here
    f.world.origins.set("u4", { origin: "user", sessionID: "ses_elsewhere" });
    assert.equal(await f.engine.classifySession(RUN_SES), "not-led");
    assert.equal(started(f).length, 0);
  } finally {
    await f.cleanup();
  }
});

test("automated sends after the run ended never make the chat led: a scheduled prompt, a peer message, a webhook, a job, the CTO, a suggestion, an unknown sender", async () => {
  const f = await fixture();
  try {
    const why = "this is a routine run's chat; Manta leads it once the run has ended and you have written in it yourself";
    const senders = ["schedule", "peer", "webhook", "job", "routine", "cto", "plugin", "unknown"];
    f.world.users[RUN_SES] = [user("u1", OPENING, 1_000), ...senders.map((origin, i) => user(`a_${origin}`, `a ${origin} prompt with brand new text`, 20_000 + i))];
    for (const origin of senders) f.world.origins.set(`a_${origin}`, { origin, sessionID: RUN_SES });
    assert.equal(await f.engine.classifySession(RUN_SES), "not-led");
    assert.deepEqual(await f.engine.handoff(hCall(f)), { ok: false, error: live(why) });
    assert.deepEqual(await f.engine.chatProjects(pCall(f)), { ok: false, error: `${OWN_CHAT_ONLY}: ${why}` });
    assert.deepEqual(await f.engine.leadBrief(RUN_SES), { status: "ok", text: "", cache: false }, "still volatile: the plugin asks again");
    // an origin string nobody has heard of is not the person either (fail closed for a sender added later)
    f.world.origins.set("a_unknown", { origin: "somethingNew", sessionID: RUN_SES });
    assert.equal(await f.engine.classifySession(RUN_SES), "not-led");
    // the person then writes: led, whatever the automated sends around it
    f.world.users[RUN_SES].push(user("u2", "Move the ronda work to the Manta agents.", 30_000));
    assert.equal(await f.engine.classifySession(RUN_SES), "led");
    assert.equal(started(f).length, 0);
  } finally {
    await f.cleanup();
  }
});

test("a fact that can't be read is unknown, never a guess", async () => {
  const f = await fixture();
  try {
    f.world.factsThrow = true;
    assert.equal(await f.engine.classifySession(RUN_SES), "unknown", "the routines store");
    assert.deepEqual(await f.engine.handoff(hCall(f)), { ok: false, error: "Couldn't check this chat; try again" });
    assert.deepEqual(await f.engine.chatProjects(pCall(f)), { ok: false, error: "Couldn't check this conversation; try again" });
    f.world.factsThrow = false;
    f.world.usersThrow = true;
    assert.equal(await f.engine.classifySession(RUN_SES), "unknown", "the chat's messages");
    f.world.usersThrow = false;
    f.world.originsThrow = true;
    assert.equal(await f.engine.classifySession(RUN_SES), "unknown", "the record of who wrote the message");
    assert.deepEqual(await f.engine.leadBrief(RUN_SES), { status: "unknown" }, "an uncached 503, never a cached answer");
    f.world.originsThrow = false;
    f.world.runs[RUN_ID] = { ...f.world.runs[RUN_ID], endedAt: null };
    assert.equal(await f.engine.classifySession(RUN_SES), "unknown", "an ended run with no end time");
    f.world.runs[RUN_ID].endedAt = ENDED_AT;
    assert.equal(await f.engine.classifySession(RUN_SES), "led", "readable again");
    assert.equal(started(f).length, 0);
  } finally {
    await f.cleanup();
  }
});

test("an unreadable origin store matters only when there is a message to judge", async () => {
  const f = await fixture();
  try {
    f.world.originsThrow = true;
    f.world.users[RUN_SES] = [user("u1", OPENING, 1_000)];
    assert.equal(await f.engine.classifySession(RUN_SES), "not-led", "nothing was written after the end: not led, no need to read the store");
  } finally {
    await f.cleanup();
  }
});

test("without a routines engine, or without a way to read who wrote a message, a routine run's chat is unknown", async () => {
  const f = await fixture();
  try {
    const base = f.base;
    const bare = createAgentsEngine({
      root: join(base, "home", ".manta", "agents"),
      home: join(base, "home"),
      templatesDir: join(base, "templates"),
      isGitRepo: async () => true,
      editConfig: fakeConfigWriter({ cfg: { agent: {} }, edits: [], reloads: 0 }),
      reload: async () => ({ ok: true, reloaded: true }),
      log: { warn: () => {} },
      retryDelayMs: 0,
      oc: { listMessages: async () => [], readSession: async () => ({ state: "found", session: f.world.sessions[RUN_SES] }), listRawTimeline: async () => f.world.users[RUN_SES] },
      delegate: { loadRecords: async () => [], loadRecordsStrict: async () => [] },
      tmux: {},
      isManagedSession: async () => false,
      isCtoSessionStrict: async () => false,
      autonomyPolicy: async () => MODES.balanced,
      syncState: { refreshNow: async () => {} },
    });
    await bare.init();
    assert.equal(await bare.classifySession(RUN_SES), "unknown");
    const noOrigins = createAgentsEngine({
      root: join(base, "home", ".manta", "agents"),
      home: join(base, "home"),
      templatesDir: join(base, "templates"),
      isGitRepo: async () => true,
      editConfig: fakeConfigWriter({ cfg: { agent: {} }, edits: [], reloads: 0 }),
      reload: async () => ({ ok: true, reloaded: true }),
      log: { warn: () => {} },
      retryDelayMs: 0,
      oc: { listMessages: async () => [], readSession: async () => ({ state: "found", session: f.world.sessions[RUN_SES] }), listRawTimeline: async () => f.world.users[RUN_SES] },
      routines: { runFacts: async (id) => f.world.runs[id] },
      delegate: { loadRecords: async () => [], loadRecordsStrict: async () => [] },
      tmux: {},
      isManagedSession: async () => false,
      isCtoSessionStrict: async () => false,
      autonomyPolicy: async () => MODES.balanced,
      syncState: { refreshNow: async () => {} },
    });
    await noOrigins.init();
    assert.equal(await noOrigins.classifySession(RUN_SES), "unknown", "the engine has no origin reader wired");
  } finally {
    await f.cleanup();
  }
});

test("a run that is gone from the routines store, or a session that isn't the run's, is not led", async () => {
  const f = await fixture();
  try {
    delete f.world.runs[RUN_ID];
    assert.equal(await f.engine.classifySession(RUN_SES), "not-led");
    assert.deepEqual(await f.engine.handoff(hCall(f)), { ok: false, error: live("this is a routine run's chat, and its run is no longer on this box") });
    f.world.runs[RUN_ID] = { status: "done", ended: true, endedAt: ENDED_AT, sessionID: "ses_another" };
    assert.equal(await f.engine.classifySession(RUN_SES), "not-led", "the run records another session");
  } finally {
    await f.cleanup();
  }
});

test("every other internal chat stays not led: trials, forge descriptions, a marker with no run, housekeeping agents", async () => {
  const f = await fixture();
  try {
    for (const [name, session] of [
      ["internal, no routine ids (a trial / a forge description)", { id: "ses_x", directory: f.rondaDir, metadata: { manta: { internal: true } } }],
      ["a routine id with no run id", { id: "ses_x", directory: f.rondaDir, metadata: { manta: { internal: true, routineId: ROUTINE_ID } } }],
      ["a run id with no routine id", { id: "ses_x", directory: f.rondaDir, metadata: { manta: { internal: true, runId: RUN_ID } } }],
      ["ids of the wrong type", { id: "ses_x", directory: f.rondaDir, metadata: { manta: { internal: true, routineId: 7, runId: {} } } }],
      ["an opencode housekeeping agent", { id: "ses_x", directory: f.rondaDir, agent: "title" }],
    ]) {
      f.world.sessions.ses_x = session;
      f.world.users.ses_x = [user("u1", "hello", 50_000)]; // the user wrote, after any run ended — makes no difference
      assert.equal(await f.engine.classifySession("ses_x"), "not-led", name);
    }
    assert.deepEqual(await f.engine.handoff(hCall(f, "ses_x")), { ok: false, error: live("this is one of Manta's own background sessions") });
  } finally {
    await f.cleanup();
  }
});

test("a job's child session and a subagent stay not led, with their own reason; a taken-over run's chat that is also a job's child is not led", async () => {
  const f = await fixture();
  try {
    f.world.sessions.ses_child = { id: "ses_child", directory: f.rondaDir };
    f.world.managed = true;
    assert.deepEqual(await f.engine.handoff(hCall(f, "ses_child")), { ok: false, error: live("this chat is a background task's session") });
    assert.deepEqual(await f.engine.chatProjects(pCall(f, "ses_child")), { ok: false, error: `${OWN_CHAT_ONLY}: this chat is a background task's session` });
    // the run's own chat, run over and user written, but it is a job's child: the later checks still apply
    assert.equal(await f.engine.classifySession(RUN_SES), "not-led");
    f.world.managed = false;
    f.world.sessions.ses_sub = { id: "ses_sub", directory: f.rondaDir, parentID: RUN_SES };
    assert.deepEqual(await f.engine.handoff(hCall(f, "ses_sub")), { ok: false, error: live("this chat is a subagent's session") });
    assert.equal(started(f).length, 0);
  } finally {
    await f.cleanup();
  }
});

test("lead brief: a routine chat not led YET answers cache:false (the plugin must ask again); once taken over it carries the brief; nothing else says cache:false", async () => {
  const f = await fixture();
  try {
    // the run is live
    f.world.runs[RUN_ID] = { status: "running", ended: false, endedAt: null, sessionID: RUN_SES };
    assert.deepEqual(await f.engine.leadBrief(RUN_SES), { status: "ok", text: "", cache: false }, "run live");
    // the run is over, nobody has written yet
    f.world.runs[RUN_ID] = { status: "done", ended: true, endedAt: ENDED_AT, sessionID: RUN_SES };
    f.world.users[RUN_SES] = [user("u1", OPENING, 1_000)];
    assert.deepEqual(await f.engine.leadBrief(RUN_SES), { status: "ok", text: "", cache: false }, "run over, nobody wrote");
    // the person writes: the very next ask gets the brief
    f.world.users[RUN_SES].push(user("u2", "Move the ronda work to the Manta agents.", 20_000));
    const taken = await f.engine.leadBrief(RUN_SES);
    assert.equal(taken.status, "ok");
    assert.ok(taken.text.length > 0);
    assert.equal("cache" in taken, false, "a brief is cached as always");
    // answers that never change on their own stay plain (and so cached by the plugin)
    f.world.sessions.ses_trial = { id: "ses_trial", directory: f.rondaDir, metadata: { manta: { internal: true } } };
    assert.deepEqual(await f.engine.leadBrief("ses_trial"), { status: "ok", text: "" }, "a trial / forge session");
    f.world.sessions.ses_job = { id: "ses_job", directory: f.rondaDir };
    f.world.managed = true;
    assert.deepEqual(await f.engine.leadBrief("ses_job"), { status: "ok", text: "" }, "a job's child");
    f.world.managed = false;
    delete f.world.runs[RUN_ID];
    assert.deepEqual(await f.engine.leadBrief(RUN_SES), { status: "ok", text: "" }, "a run that is gone for good");
    // an unreadable fact is still "try again" (503), never a cached answer
    f.world.runs[RUN_ID] = { status: "done", ended: true, endedAt: ENDED_AT, sessionID: RUN_SES };
    f.world.factsThrow = true;
    assert.deepEqual(await f.engine.leadBrief(RUN_SES), { status: "unknown" });
  } finally {
    await f.cleanup();
  }
});

test("a session nobody can name is refused with the generic sentence, not a reason", async () => {
  const f = await fixture();
  try {
    assert.deepEqual(await f.engine.handoff(hCall(f, "ses_nowhere")), { ok: false, error: NOT_LEAD });
    assert.deepEqual(await f.engine.chatProjects(pCall(f, "ses_nowhere")), { ok: false, error: OWN_CHAT_ONLY });
  } finally {
    await f.cleanup();
  }
});
