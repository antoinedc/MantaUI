// The auto-handoff rpc channels (spec §15) and the admission seam on the client
// send / command channels. The engine is a stub: its own behaviour is covered in
// src/server/handoff/*.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { stubRpcDeps } from "./fixtures/rpcStubDeps.mjs";
import { dispatch, buildHandlers, handleRpcRequest } from "./rpc.mjs";
import { HandoffError } from "./handoff/engine.mjs";

const stubDeps = () => stubRpcDeps({ local: { configUpdate: async (p) => p } });

function rig(handoffOver = {}) {
  const log = [];
  const oc = { sendPrompt: async (i) => log.push(["rawSend", i]), runCommand: async (i) => log.push(["rawRun", i]) };
  const handoff = {
    create: async (i) => (log.push(["create", i]), { id: "hof_1", state: "generating" }),
    list: (i) => (log.push(["list", i]), { records: [], links: {} }),
    get: (id) => (id === "hof_1" ? { id } : null),
    start: async (id, i) => (log.push(["start", id, i]), { id, state: "committed" }),
    retry: async (id) => ({ id, state: "ready" }),
    dismiss: async (id) => (log.push(["dismiss", id]), { id, state: "dismissed" }),
    setMode: async (sid, mode) => (log.push(["setMode", sid, mode]), mode),
    draftConsumed: async (id, rev) => void log.push(["draftConsumed", id, rev]),
    admitPrompt: async (i) => (log.push(["admit", i]), { deliveredTo: "ses_live" }),
    guardCommand: (sid) => ({ target: sid === "ses_old" ? "ses_live" : sid }),
    ...handoffOver,
  };
  return { handlers: buildHandlers({ oc, handoff, ...stubDeps() }), log, handoff };
}

test("the handoff:* channels are the REST routes' twins: same payloads, {handoff} wrappers", async () => {
  const { handlers, log } = rig();
  assert.deepEqual(await dispatch(handlers, "handoff:create", [{ sessionId: "s", trigger: "user" }]), { handoff: { id: "hof_1", state: "generating" } });
  assert.deepEqual(await dispatch(handlers, "handoff:list", [{ sessionId: "s" }]), { records: [], links: {} });
  assert.deepEqual(await dispatch(handlers, "handoff:get", [{ id: "hof_1" }]), { handoff: { id: "hof_1" } });
  assert.deepEqual(await dispatch(handlers, "handoff:start", [{ id: "hof_1", how: "clear", disposition: "send", text: "t" }]), { handoff: { id: "hof_1", state: "committed" } });
  assert.deepEqual(log.find((l) => l[0] === "start"), ["start", "hof_1", { id: "hof_1", how: "clear", disposition: "send", text: "t" }]);
  assert.deepEqual(await dispatch(handlers, "handoff:retry", [{ id: "hof_1" }]), { handoff: { id: "hof_1", state: "ready" } });
  assert.equal(await dispatch(handlers, "handoff:draft-consumed", [{ id: "hof_1", draftRevision: 2 }]), undefined);
  assert.deepEqual(log.at(-1), ["draftConsumed", "hof_1", 2]);
});

test("handoff:dismiss and handoff:set-mode answer {handoff} / {mode}", async () => {
  const { handlers, log } = rig();
  assert.deepEqual(await dispatch(handlers, "handoff:dismiss", [{ id: "hof_1" }]), { handoff: { id: "hof_1", state: "dismissed" } });
  assert.deepEqual(await dispatch(handlers, "handoff:set-mode", [{ sessionId: "ses_a", mode: "off" }]), { mode: "off" });
  assert.deepEqual(log, [["dismiss", "hof_1"], ["setMode", "ses_a", "off"]]);
  const refuse = rig({ dismiss: async () => { throw new HandoffError("not_ready", "This handoff can no longer be dismissed."); } });
  await assert.rejects(dispatch(refuse.handlers, "handoff:dismiss", [{ id: "hof_1" }]), (e) => e.code === "not_ready");
});

test("handoff:get of a missing record throws the expired code", async () => {
  const { handlers } = rig();
  await assert.rejects(dispatch(handlers, "handoff:get", [{ id: "hof_x" }]), (e) => e.code === "expired" && e.name === "HandoffError");
});

test("without an engine the channels answer an actionable error and sends take the raw route", async () => {
  const log = [];
  const handlers = buildHandlers({ oc: { sendPrompt: async (i) => log.push(i), runCommand: async (i) => log.push(i) }, ...stubDeps() });
  await assert.rejects(dispatch(handlers, "handoff:list", [{ sessionId: "s" }]), /isn't available/);
  await dispatch(handlers, "opencode:prompt", [{ sessionId: "ses_a", text: "x" }]);
  assert.deepEqual(log, [{ sessionId: "ses_a", text: "x", origin: "user" }]);
});

test("opencode:prompt goes through the admission seam and returns where it landed", async () => {
  const { handlers, log } = rig();
  const res = await dispatch(handlers, "opencode:prompt", [{ sessionId: "ses_old", text: "hi", messageID: "msg_1" }]);
  assert.deepEqual(res, { deliveredTo: "ses_live" });
  assert.deepEqual(log, [["admit", { sessionId: "ses_old", text: "hi", messageID: "msg_1", origin: "user" }]]);
});

test("opencode:prompt stamps origin user server-side: a client-supplied origin is overwritten, on both routes", async () => {
  const { handlers, log } = rig();
  await dispatch(handlers, "opencode:prompt", [{ sessionId: "ses_old", text: "hi", origin: "schedule" }]);
  assert.equal(log[0][1].origin, "user");
  const raw = [];
  const noEngine = buildHandlers({ oc: { sendPrompt: async (i) => raw.push(i) }, ...stubDeps() });
  await dispatch(noEngine, "opencode:prompt", [{ sessionId: "ses_a", text: "x", origin: "plugin" }]);
  assert.equal(raw[0].origin, "user");
});

test("opencode:run-command is resolved to the live session, or refused while a handoff owns it", async () => {
  const { handlers, log } = rig();
  await dispatch(handlers, "opencode:run-command", [{ sessionId: "ses_old", command: "init", arguments: "" }]);
  assert.equal(log[0][0], "rawRun");
  assert.equal(log[0][1].sessionId, "ses_live");
  const busy = rig({ guardCommand: () => { throw new HandoffError("busy", "A handoff is starting — try again in a moment."); } });
  await assert.rejects(dispatch(busy.handlers, "opencode:run-command", [{ sessionId: "ses_a", command: "init" }]), /handoff is starting/);
  assert.equal(busy.log.length, 0);
});

test("config:update validates handoffMode", async () => {
  const { handlers } = rig();
  await assert.rejects(dispatch(handlers, "config:update", [{ handoffMode: "sometimes" }]), /handoffMode must be/);
  for (const mode of ["auto", "suggest", "off"]) {
    const r = await dispatch(handlers, "config:update", [{ handoffMode: mode }]).then(() => null, (e) => e);
    assert.ok(!r || !/handoffMode must be/.test(String(r.message)), `${mode} is accepted`);
  }
});

function exchange() {
  const listeners = {};
  const req = { headers: {}, on(ev, fn) { listeners[ev] = fn; return req; }, _fire: (ev, a) => listeners[ev]?.(a) };
  const res = { status: null, body: null, writeHead(s) { this.status = s; }, end(b) { this.body = b; } };
  return { req, res };
}

test("over HTTP a HandoffError keeps its status and code: {error: code, message, handoff?}", async () => {
  const handlers = {
    "x:conflict": () => { throw new HandoffError("already_started", "This handoff was already started.", { handoff: { id: "hof_1" } }); },
    "x:other": () => { throw new Error("plain failure"); },
  };
  for (const [channel, status, want] of [
    ["x:conflict", 409, { error: "already_started", message: "This handoff was already started.", handoff: { id: "hof_1" } }],
    ["x:other", 500, { error: "plain failure" }],
  ]) {
    const { req, res } = exchange();
    const done = handleRpcRequest(handlers, channel, req, res);
    req._fire("data", JSON.stringify({ args: [] }));
    await req._fire("end");
    await done;
    assert.equal(res.status, status);
    assert.deepEqual(JSON.parse(res.body), want);
  }
});

// ---- handoff-thread-1 ----
test("thread:get answers from the engine, and the reads and the window lists carry its facts", async () => {
  const thread = { threadId: "ses_1", liveSessionId: "ses_2", parts: [{ sessionId: "ses_1" }, { sessionId: "ses_2" }], handoff: null };
  const handoff = { thread: () => thread, threadResolver: () => () => thread, handoffMessageOf: () => ({ id: "msg_h" }) };
  const reads = [];
  const oc = { listMessages: async (_s, o) => (reads.push(o), []), getMessage: async (_s, _m, o) => (reads.push(o), null) };
  const tmux = { killWindow: async () => [{ tmuxSession: "p", windows: [{ index: 0, opencodeSessionId: "ses_2" }] }] };
  const deps = stubDeps();
  const handlers = buildHandlers({ ...deps, oc, tmux, handoff });
  assert.deepEqual(await dispatch(handlers, "thread:get", ["ses_2"]), thread);
  await dispatch(handlers, "opencode:messages", ["ses_2", { view: true }]);
  await dispatch(handlers, "opencode:message", ["ses_2", "msg_h", { view: true }]);
  assert.deepEqual(reads.map((o) => o.handoffMessage), [{ id: "msg_h" }, { id: "msg_h" }]);
  await dispatch(handlers, "opencode:messages", ["ses_2", { handoffMessage: { id: "forged" } }]);
  const killed = await dispatch(handlers, "tmux:kill-window", [{}]);
  assert.equal(killed[0].windows[0].threadId, "ses_1");
});

test("sessions:close wholeThread asks the engine, the agents and OpenCode's child list, and deletes each part", async () => {
  let agentChat = false;
  const deleted = [];
  const asked = [];
  const handoff = { withWholeThread: async (sid, run) => run({ parts: ["ses_1", sid], isLinked: () => true }) };
  const oc = { deleteSessionRaw: async (sid) => void deleted.push(sid), listChildSessions: async (sid) => (asked.push(sid), []) };
  const tmux = { listProjects: async () => [{ tmuxSession: "p", windows: [{ index: 0, opencodeSessionId: "ses_2" }] }], killWindow: async () => [] };
  const agents = { isAgentConversation: async () => agentChat };
  const handlers = buildHandlers({ ...stubDeps(), oc, tmux, handoff, agents });
  const close = () => dispatch(handlers, "sessions:close", [{ project: "p", windowIndex: 0, deleteConversation: true, wholeThread: true, expect: { opencodeSessionId: "ses_2" } }]);
  agentChat = true;
  assert.equal((await close()).ok, false);
  assert.deepEqual(deleted, []);
  agentChat = false;
  assert.equal((await close()).ok, true);
  assert.deepEqual(asked, ["ses_1"]);
  assert.deepEqual(deleted, ["ses_1", "ses_2"]);
});
