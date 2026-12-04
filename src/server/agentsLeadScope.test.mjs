// Where the lead leads. Manta leads EVERY chat except: a routine run's chat while the run is not over, a background job's session while the
// job lives (running or paused), a subagent's session, any other internal session (trials, forge, knowledge), an agent's own conversation
// and the CTO conversation. Once a run or a job has ended, whoever continues in its session is in an ordinary chat: `agent_handoff`,
// `agent_projects` and the lead brief work there. A not-led answer that changes when the work ends is VOLATILE (the lead brief says
// `cache:false`, so the plugin asks again) and is answered from memory. Fakes for opencode, the delegate, the project registry and the
// routines engine; real folders; nothing live.
import { test } from "node:test";
import assert from "node:assert/strict";
import fsPromises from "node:fs/promises";
import { mkdtemp, mkdir, writeFile, rm, cp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentsEngine, OWN_CHAT_ONLY } from "./agents.mjs";
import { _setOcTransport, _resetSessionDirectoryCache, sendPrompt, setPromptOrigins, setRequestObserver, listMessagesSince, getMessage } from "./opencode.mjs";
import { createPromptOrigins } from "./promptOrigins.mjs";
import { createRequestStore } from "./requests/store.mjs";
import { createRequestsEngine } from "./requests/engine.mjs";
import { createScopeResolver } from "./requests/scope.mjs";
import { buildHandlers } from "./rpc.mjs";
import { stubRpcDeps } from "./fixtures/rpcStubDeps.mjs";
import { MODES } from "../shared/autonomyShared.mjs";
import { fakeConfigWriter } from "./fixtures/agentConfigFake.mjs";

const REAL_TEMPLATES = fileURLToPath(new URL("./agentTemplates", import.meta.url));
const AGENT = (name) => `---\nname: ${name}\ndescription: Does ${name} things.\nisolation: worktree\n---\nYou are ${name}.\n`;

const RUN_SES = "ses_routine_run";
const JOB_SES = "ses_job_child";
const RUN_ID = "de207dfc9f";
const ROUTINE_ID = "7c14e051";
const RONDA = "ronda-0f9e8d7c6b";

const NOT_LEAD = "Only the lead can hand off work";
const because = (why) => `${NOT_LEAD}: ${why}`;
const RUN_LIVE = "this is a routine run's chat and the run is still going";
const TASK_LIVE = "this is a background task's session and the task is still running";
const VOLATILE = { status: "ok", text: "", cache: false };
const PLAIN_EMPTY = { status: "ok", text: "" };

async function fixture() {
  const base = await mkdtemp(join(tmpdir(), "agents-lead-scope-"));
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
    sessions: {
      [RUN_SES]: { id: RUN_SES, directory: rondaDir, metadata: { manta: { internal: true, routineId: ROUTINE_ID, runId: RUN_ID } } },
      [JOB_SES]: { id: JOB_SES, directory: rondaDir, parentID: "ses_starter" }, // a job's child is created under the chat that started it
    },
    runs: { [RUN_ID]: { status: "done", ended: true, sessionID: RUN_SES } }, // what the routines engine says about each run
    jobs: {}, // session id → "live" | "ended" (anything else: none) — what the delegate says
    liveInMemory: new Set(), // sessions the delegate's live index knows
    factsThrow: false,
    jobsThrow: false,
    failNextRead: false,
    cto: false,
    records: [],
    seq: 0,
  };
  const calls = { startJob: [], startApproval: [], factsReads: 0, storeReads: 0, sessionReads: 0, fileReads: [] };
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
  const recordingFs = { ...fsPromises, readFile: async (p, ...a) => (calls.fileReads.push(String(p)), fsPromises.readFile(p, ...a)) };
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
      readSession: async (sid) => {
        calls.sessionReads++;
        if (world.failNextRead) {
          world.failNextRead = false;
          throw new Error("opencode didn't answer");
        }
        return world.sessions[sid] ? { state: "found", session: world.sessions[sid] } : { state: "missing" };
      },
      sessionExists: async (id) => !!world.sessions[id],
      listQuestions: async () => [],
    },
    routines: {
      runFacts: async (runId) => {
        calls.factsReads++;
        if (world.factsThrow) throw new Error("routines store unreadable");
        return world.runs[runId] ?? null;
      },
    },
    jobSessionState: async (sid, opts) => {
      if (opts?.memoryOnly) return world.liveInMemory.has(sid) ? "live" : null;
      calls.storeReads++;
      if (world.jobsThrow) throw new Error("jobs store unreadable");
      return world.liveInMemory.has(sid) ? "live" : (world.jobs[sid] ?? "none");
    },
    delegate,
    tmux: { listProjects: async () => [], newWindow: async () => ({ windowIndex: 3 }), newSession: async () => ({ windowIndex: 0 }), restampSessionId: async () => {} },
    registry: {
      identify: async (d) => (d === rondaDir ? { slug: RONDA } : null),
      list: async () => [{ slug: RONDA, displayName: "Ronda", paths: [rondaDir] }],
      get: async (slug) => (slug === RONDA ? { slug: RONDA, displayName: "Ronda", paths: [rondaDir] } : null),
      lookup: async (d) => (d === rondaDir ? { slug: RONDA } : null),
    },
    isCtoSessionStrict: async (sid) => world.cto && sid === "ses_cto",
    configGet: async () => ({ chatAutoAllow: true }),
    autonomyPolicy: async () => MODES.balanced,
    listApprovedModels: async () => ["anthropic/claude-sonnet-5-5"],
    syncState: { refreshNow: async () => {} },
  });
  await engine.init();
  return { base, engine, world, calls, rondaDir, cleanup: () => rm(base, { recursive: true, force: true }) };
}

let seq = 0;
function hCall(f, sessionID) {
  const n = ++seq;
  const body = { sessionID, messageID: `msg_${n}`, callID: `call_${n}`, agent: "dev", title: "Ronda MCP errors", brief: "Look at the ronda MCP tool errors." };
  const input = { agent: body.agent, title: body.title, brief: body.brief };
  (f.world.messages[sessionID] ??= []).push({ info: { id: body.messageID, role: "assistant", agent: "build" }, parts: [{ type: "tool", tool: "agent_handoff", callID: body.callID, state: { status: "running", input } }] });
  return body;
}
function pCall(f, sessionID) {
  const n = ++seq;
  (f.world.messages[sessionID] ??= []).push({ info: { id: `msg_${n}`, role: "assistant", agent: "build" }, parts: [{ type: "tool", tool: "agent_projects", callID: `call_${n}`, state: { status: "running", input: {} } }] });
  return { sessionID, messageID: `msg_${n}`, callID: `call_${n}` };
}
const started = (f) => [...f.calls.startJob, ...f.calls.startApproval];
const ledBrief = (b) => b.status === "ok" && b.text.length > 0 && !("cache" in b);

test("a finished routine run's chat is led, whoever writes in it: agent_handoff, agent_projects and the lead brief work there", async () => {
  const f = await fixture();
  try {
    for (const status of ["done", "failed", "timed_out", "cancelled", "skipped"]) {
      f.world.runs[RUN_ID] = { status, ended: true, sessionID: RUN_SES };
      assert.equal(await f.engine.classifySession(RUN_SES), "led", status);
    }
    // nothing about who wrote the next message is read: no timeline, no origin record is even available to the engine
    const handed = await f.engine.handoff(hCall(f, RUN_SES));
    assert.equal(handed.ok, true, JSON.stringify(handed));
    assert.equal(started(f)[0].parentSessionID, RUN_SES, "the result comes back to this chat");
    assert.equal(started(f)[0].parentDirectory, f.rondaDir);
    const listed = await f.engine.chatProjects(pCall(f, RUN_SES));
    assert.equal(listed.ok, true, JSON.stringify(listed));
    assert.deepEqual(listed.projects.map((p) => p.id), [RONDA]);
    assert.ok(ledBrief(await f.engine.leadBrief(RUN_SES)), "Manta's brief reaches the chat it now leads, cached like any other");
  } finally {
    await f.cleanup();
  }
});

test("a routine run that is not over is not led — queued, running or waiting on an answer — and says so, volatile", async () => {
  const f = await fixture();
  try {
    for (const status of ["queued", "running", "needs_input"]) {
      f.world.runs[RUN_ID] = { status, ended: false, sessionID: RUN_SES };
      assert.equal(await f.engine.classifySession(RUN_SES), "not-led", status);
      assert.deepEqual(await f.engine.handoff(hCall(f, RUN_SES)), { ok: false, error: because(RUN_LIVE) }, status);
      assert.deepEqual(await f.engine.chatProjects(pCall(f, RUN_SES)), { ok: false, error: `${OWN_CHAT_ONLY}: ${RUN_LIVE}` }, status);
      assert.deepEqual(await f.engine.leadBrief(RUN_SES), VOLATILE, status);
    }
    assert.equal(started(f).length, 0);
    // the same chat, the moment the run ends: the very next ask gets the brief
    f.world.runs[RUN_ID] = { status: "done", ended: true, sessionID: RUN_SES };
    assert.ok(ledBrief(await f.engine.leadBrief(RUN_SES)));
  } finally {
    await f.cleanup();
  }
});

test("when the quick look at a live run's chat couldn't read the session, the full check still answers volatile", async () => {
  const f = await fixture();
  try {
    f.world.runs[RUN_ID] = { status: "running", ended: false, sessionID: RUN_SES };
    f.world.failNextRead = true; // the first read (the quick look) fails, classify's own read succeeds
    assert.deepEqual(await f.engine.leadBrief(RUN_SES), VOLATILE);
  } finally {
    await f.cleanup();
  }
});

test("a job's session is not led while the job lives (running, paused) and is led once it has ended", async () => {
  const f = await fixture();
  try {
    f.world.jobs[JOB_SES] = "live";
    assert.equal(await f.engine.classifySession(JOB_SES), "not-led");
    assert.deepEqual(await f.engine.handoff(hCall(f, JOB_SES)), { ok: false, error: because(TASK_LIVE) });
    assert.deepEqual(await f.engine.chatProjects(pCall(f, JOB_SES)), { ok: false, error: `${OWN_CHAT_ONLY}: ${TASK_LIVE}` });
    assert.deepEqual(await f.engine.leadBrief(JOB_SES), VOLATILE);
    assert.equal(started(f).length, 0);
    // it ends: a job's session carries its starter's parentID, and that is not the subagent rule
    f.world.jobs[JOB_SES] = "ended";
    assert.equal(await f.engine.classifySession(JOB_SES), "led");
    const handed = await f.engine.handoff(hCall(f, JOB_SES));
    assert.equal(handed.ok, true, JSON.stringify(handed));
    assert.equal(started(f)[0].parentSessionID, JOB_SES);
    assert.equal((await f.engine.chatProjects(pCall(f, JOB_SES))).ok, true);
    assert.ok(ledBrief(await f.engine.leadBrief(JOB_SES)));
  } finally {
    await f.cleanup();
  }
});

test("the per-request answer for a live job or live routine run reads no jobs store, no timeline and no agent folder", async () => {
  const f = await fixture();
  try {
    // a live job the delegate's index knows: answered from memory alone
    f.world.jobs[JOB_SES] = "live";
    f.world.liveInMemory.add(JOB_SES);
    f.calls.fileReads.length = 0;
    for (let i = 0; i < 5; i++) assert.deepEqual(await f.engine.leadBrief(JOB_SES), VOLATILE);
    assert.equal(f.calls.storeReads, 0, "no jobs-store read");
    assert.equal(f.calls.factsReads, 0, "no routines read");
    assert.equal(f.calls.sessionReads, 0, "not even the session is read");
    assert.deepEqual(f.calls.fileReads, [], "no agent folder is scanned");
    // a live routine run: the routines engine's in-memory answer (its own test pins that it reads no store)
    f.world.runs[RUN_ID] = { status: "running", ended: false, sessionID: RUN_SES };
    f.calls.sessionReads = 0;
    for (let i = 0; i < 5; i++) assert.deepEqual(await f.engine.leadBrief(RUN_SES), VOLATILE);
    assert.equal(f.calls.storeReads, 0);
    assert.equal(f.calls.sessionReads, 5, "one local session read per ask, to see the run's stamp");
    assert.deepEqual(f.calls.fileReads, []);
  } finally {
    await f.cleanup();
  }
});

test("a subagent's session stays refused (not volatile: nothing reliable says it has finished); a trial or any other internal session too", async () => {
  const f = await fixture();
  try {
    f.world.sessions.ses_sub = { id: "ses_sub", directory: f.rondaDir, parentID: "ses_starter" };
    assert.equal(await f.engine.classifySession("ses_sub"), "not-led");
    assert.deepEqual(await f.engine.handoff(hCall(f, "ses_sub")), { ok: false, error: because("this chat is a subagent's session") });
    assert.deepEqual(await f.engine.leadBrief("ses_sub"), PLAIN_EMPTY);
    for (const [name, session] of [
      ["a trial / forge description / knowledge trial (internal, no run)", { id: "ses_x", directory: f.rondaDir, metadata: { manta: { internal: true } } }],
      ["a routine id with no run id", { id: "ses_x", directory: f.rondaDir, metadata: { manta: { internal: true, routineId: ROUTINE_ID } } }],
      ["a run id with no routine id", { id: "ses_x", directory: f.rondaDir, metadata: { manta: { internal: true, runId: RUN_ID } } }],
      ["ids of the wrong type", { id: "ses_x", directory: f.rondaDir, metadata: { manta: { internal: true, routineId: 7, runId: {} } } }],
      ["an opencode housekeeping agent", { id: "ses_x", directory: f.rondaDir, agent: "title" }],
    ]) {
      f.world.sessions.ses_x = session;
      assert.equal(await f.engine.classifySession("ses_x"), "not-led", name);
      assert.deepEqual(await f.engine.leadBrief("ses_x"), PLAIN_EMPTY, `${name}: refused for good, so cached`);
    }
    assert.deepEqual(await f.engine.handoff(hCall(f, "ses_x")), { ok: false, error: because("this is one of Manta's own background sessions") });
    assert.equal(started(f).length, 0);
  } finally {
    await f.cleanup();
  }
});

test("the CTO conversation and an agent's own conversation stay as they were: not led", async () => {
  const f = await fixture();
  try {
    f.world.cto = true;
    f.world.sessions.ses_cto = { id: "ses_cto", directory: f.rondaDir };
    assert.equal(await f.engine.classifySession("ses_cto"), "not-led");
    assert.deepEqual(await f.engine.handoff(hCall(f, "ses_cto")), { ok: false, error: because("this is the CTO conversation") });
    assert.deepEqual(await f.engine.leadBrief("ses_cto"), PLAIN_EMPTY);
    f.world.sessions.ses_dev = { id: "ses_dev", directory: join(f.base, "home", ".manta", "agents", "dev", "home") };
    assert.equal(await f.engine.classifySession("ses_dev"), "not-led");
  } finally {
    await f.cleanup();
  }
});

// Request tracking (spec §4.2) follows who TALKS in a session, not who leads it: every assistant conversation a person types into is
// "human" (Manta's lead chats, an agent's own conversation, the CTO conversation); the box's own sessions are "machine".
test("conversationKind: lead chats, an agent's own conversation and the CTO conversation are human; live jobs, runs in flight, subagents and internal sessions are machine", async () => {
  const f = await fixture();
  try {
    const kind = (sid) => f.engine.conversationKind(sid);
    f.world.sessions.ses_lead = { id: "ses_lead", directory: f.rondaDir };
    f.world.sessions.ses_dev = { id: "ses_dev", directory: join(f.base, "home", ".manta", "agents", "dev", "home") };
    f.world.sessions.ses_cto = { id: "ses_cto", directory: f.rondaDir };
    f.world.sessions.ses_sub = { id: "ses_sub", directory: f.rondaDir, parentID: "ses_starter" };
    f.world.sessions.ses_internal = { id: "ses_internal", directory: f.rondaDir, metadata: { manta: { internal: true } } };
    f.world.cto = true;
    assert.equal(await kind("ses_lead"), "human");
    assert.equal(await kind("ses_dev"), "human", "an agent's own conversation");
    assert.equal(await kind("ses_cto"), "human", "the CTO conversation");
    assert.equal(await kind(RUN_SES), "human", "a finished run's chat is an ordinary chat");
    f.world.runs[RUN_ID] = { status: "running", ended: false, sessionID: RUN_SES };
    assert.equal(await kind(RUN_SES), "machine", "a run in flight");
    f.world.jobs[JOB_SES] = "live";
    assert.equal(await kind(JOB_SES), "machine", "a live background task's session");
    f.world.jobs[JOB_SES] = "ended";
    assert.equal(await kind(JOB_SES), "human", "once it ended, whoever continues in it is in an ordinary chat");
    assert.equal(await kind("ses_sub"), "machine");
    assert.equal(await kind("ses_internal"), "machine");
    assert.equal(await kind("ses_missing"), "machine");
    f.world.failNextRead = true;
    assert.equal(await kind("ses_lead"), "unknown", "a fact that can't be read is never guessed");
  } finally {
    await f.cleanup();
  }
});

// The same classification, end to end: a person's message through the real rpc send and the real V2 sender, the real prompt-origin store and
// timeline reader, the REAL agents classification and the real request handlers. Only opencode's HTTP wire is scripted.
test("real ingress with the real classification: a person's ask in an agent's own conversation or the CTO conversation is tracked; live tasks, subagents and internal sessions are not; machine text is never an ask", async () => {
  const f = await fixture();
  const dir = await mkdtemp(join(tmpdir(), "agents-ingress-"));
  const SLUG = { [f.rondaDir]: "ronda-0f9e8d7c6b" };
  const agentHome = join(f.base, "home", ".manta", "agents", "dev", "home");
  f.world.cto = true; f.world.jobs[JOB_SES] = "live";
  f.world.sessions.ses_lead = { id: "ses_lead", directory: f.rondaDir };
  f.world.sessions.ses_dev = { id: "ses_dev", directory: agentHome };
  f.world.sessions.ses_cto = { id: "ses_cto", directory: f.rondaDir };
  f.world.sessions.ses_sub = { id: "ses_sub", directory: f.rondaDir, parentID: "ses_starter" };
  f.world.sessions.ses_internal = { id: "ses_internal", directory: f.rondaDir, metadata: { manta: { internal: true } } };
  const timeline = {};
  for (const sid of Object.keys(f.world.sessions)) timeline[sid] = [];
  const origins = createPromptOrigins({ path: join(dir, "origins.sqlite") });
  const store = createRequestStore({ path: join(dir, "requests", "state.sqlite"), now: () => 1000 });
  let attributions = 0;
  const engine = createRequestsEngine({ store, origins, oc: { listMessagesSince, getMessage }, now: () => 1000,
    resolveScope: createScopeResolver({ conversationKind: (sid) => f.engine.conversationKind(sid), readSession: async (sid) => ({ state: "found", session: f.world.sessions[sid] }), identify: async (d) => ({ slug: SLUG[d] ?? "box-0123456789" }), warn: () => {} }),
    classifySession: (sid) => f.engine.classifySession(sid), resolveWriter: async () => ({ providerID: "fixture", modelID: "scripted" }),
    generate: async ({ instruction }) => { attributions++; const p = JSON.parse(instruction.split("PACKET=")[1]); return JSON.stringify(p.source.userMessageId ? { v: 1, intents: [{ kind: "new", span: { start: 0, end: p.source.text.length, quote: p.source.text }, requestId: null, title: p.source.text, reason: "Synthetic expected attribution", resolvesIntakeId: null, notify: null }] } : { v: 1, answers: [], unassignedReceiptIds: [] }); } });
  setPromptOrigins(origins); setRequestObserver(engine);
  const handlers = buildHandlers(stubRpcDeps({ oc: { sendPrompt }, requests: engine }));
  _setOcTransport(async (url, init = {}) => {
    const u = new URL(String(url)), method = init.method ?? "GET", m = /^\/api\/session\/([^/]+)(\/message(?:\/([^/]+))?|\/prompt)?$/.exec(u.pathname);
    const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (!m || !timeline[m[1]]) return new Response("unexpected", { status: 599 });
    const [, sid, tail, id] = m;
    if (method === "POST" && tail === "/prompt") { const body = JSON.parse(init.body); timeline[sid].push({ id: body.id, type: "user", text: body.text, time: { created: 1100 } }); return reply({ data: {} }); }
    if (tail === "/message" || tail === undefined) return tail ? reply({ data: [...timeline[sid]].reverse(), cursor: { next: null } }) : reply({ data: { id: sid, projectID: "p", model: { providerID: "anthropic", id: "m", variant: "default" }, location: { directory: "/x" } } });
    return new Response("missing", { status: 404 });
  });
  try {
    const asks = { ses_lead: "Add dark mode", ses_dev: "Dev, review the pricing copy", ses_cto: "CTO, what next", [JOB_SES]: "typed into a live task", ses_sub: "typed into a subagent", ses_internal: "typed into an internal session" };
    for (const sid of Object.keys(asks)) await handlers["opencode:prompt"]({ sessionId: sid, text: asks[sid], messageID: `msg_${sid}`, delivery: "steer" });
    // delegated work reporting back into the agent's conversation, and the CTO's own background delivery: no human origin
    await sendPrompt({ sessionId: "ses_dev", text: "Task finished: reviewed", messageID: "msg_result", delivery: "steer" });
    await sendPrompt({ sessionId: "ses_cto", text: "Background: check-up ran", messageID: "msg_bg", delivery: "steer" });
    for (const sid of Object.keys(asks)) await engine.observeRaw({ type: "session.inbox.delivered", data: { sessionID: sid, inboxID: `msg_${sid}` } });
    await engine.reconnect(); await engine.idle();
    const quotes = async (sid) => (await handlers["requests:conversation"]({ sessionId: sid })).requests.map((r) => [r.request.projectSlug, r.source.span.quote]);
    assert.deepEqual(await quotes("ses_lead"), [["ronda-0f9e8d7c6b", asks.ses_lead]]);
    assert.deepEqual(await quotes("ses_dev"), [["box-0123456789", asks.ses_dev]]);
    assert.deepEqual(await quotes("ses_cto"), [["ronda-0f9e8d7c6b", asks.ses_cto]]);
    for (const sid of [JOB_SES, "ses_sub", "ses_internal"]) assert.equal(store.enrollment(sid), null, `${sid} is not a conversation a person has`);
    assert.equal(attributions, 3);
  } finally {
    _setOcTransport(null); _resetSessionDirectoryCache(); setRequestObserver(null); setPromptOrigins(null);
    await engine.idle(); engine.stop(); store.close(); origins.close();
    await rm(dir, { recursive: true, force: true }); await f.cleanup();
  }
});

test("a run that is gone from the routines store, or a session that isn't the run's, is not led and not volatile", async () => {
  const f = await fixture();
  try {
    delete f.world.runs[RUN_ID];
    assert.equal(await f.engine.classifySession(RUN_SES), "not-led");
    assert.deepEqual(await f.engine.handoff(hCall(f, RUN_SES)), { ok: false, error: because("this is a routine run's chat, and its run is no longer on this box") });
    assert.deepEqual(await f.engine.leadBrief(RUN_SES), PLAIN_EMPTY);
    f.world.runs[RUN_ID] = { status: "done", ended: true, sessionID: "ses_another" };
    assert.equal(await f.engine.classifySession(RUN_SES), "not-led", "the run records another session");
  } finally {
    await f.cleanup();
  }
});

test("a fact that can't be read is unknown, never a guess — and never a cached answer", async () => {
  const f = await fixture();
  try {
    f.world.factsThrow = true;
    assert.equal(await f.engine.classifySession(RUN_SES), "unknown", "the routines store");
    assert.deepEqual(await f.engine.handoff(hCall(f, RUN_SES)), { ok: false, error: "Couldn't check this chat; try again" });
    assert.deepEqual(await f.engine.chatProjects(pCall(f, RUN_SES)), { ok: false, error: "Couldn't check this conversation; try again" });
    assert.deepEqual(await f.engine.leadBrief(RUN_SES), { status: "unknown" });
    f.world.factsThrow = false;
    f.world.jobsThrow = true;
    assert.equal(await f.engine.classifySession(JOB_SES), "unknown", "the jobs store");
    assert.deepEqual(await f.engine.leadBrief(JOB_SES), { status: "unknown" });
    f.world.jobsThrow = false;
    f.world.jobs[JOB_SES] = "ended";
    assert.equal(await f.engine.classifySession(JOB_SES), "led", "readable again");
    assert.equal(started(f).length, 0);
  } finally {
    await f.cleanup();
  }
});

test("without a routines engine a routine run's chat is unknown; without a way to read the jobs a plain chat is unknown", async () => {
  const f = await fixture();
  try {
    const common = (extra) => ({
      root: join(f.base, "home", ".manta", "agents"),
      home: join(f.base, "home"),
      templatesDir: join(f.base, "templates"),
      isGitRepo: async () => true,
      editConfig: fakeConfigWriter({ cfg: { agent: {} }, edits: [], reloads: 0 }),
      reload: async () => ({ ok: true, reloaded: true }),
      log: { warn: () => {} },
      retryDelayMs: 0,
      oc: { listMessages: async () => [], readSession: async (sid) => ({ state: "found", session: f.world.sessions[sid] }) },
      delegate: { loadRecords: async () => [], loadRecordsStrict: async () => [] },
      tmux: {},
      isCtoSessionStrict: async () => false,
      autonomyPolicy: async () => MODES.balanced,
      syncState: { refreshNow: async () => {} },
      ...extra,
    });
    const noRoutines = createAgentsEngine(common({ jobSessionState: async () => "none" }));
    await noRoutines.init();
    assert.equal(await noRoutines.classifySession(RUN_SES), "unknown");
    const noJobs = createAgentsEngine(common({ routines: { runFacts: async () => ({ ended: true, sessionID: RUN_SES }) } }));
    await noJobs.init();
    assert.equal(await noJobs.classifySession(RUN_SES), "unknown");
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
