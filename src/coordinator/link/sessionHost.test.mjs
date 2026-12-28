// A session that runs on a machine behaves like a local one: the seam in opencode.mjs, the host behind it and a small fake of the
// coordinator's `/engine/*`. The engine is a stubbed transport, so every request that reaches it is counted.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as oc from "../../server/opencode.mjs";
import { createStreamInterpreter } from "../../server/streamInterp.mjs";
import { createStatusReconciler } from "../../server/statusReconcile.mjs";
import { startCoordinator } from "./client.mjs";
import { LINK_HEADER } from "./common.mjs";
import { sleep, until } from "./load.mjs";
import { createSessionHost } from "./sessionHost.mjs";

const SECRET = "link-test-marker";
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const form = (id, sessionID) => ({ id, sessionID, mode: "form", metadata: { kind: "question" }, fields: [{ key: "q0", title: "Pick", description: "Which?", type: "string", options: [{ value: "a", label: "a" }] }] });
const ask = (id, sessionID) => ({ id, sessionID, action: "shell", resources: ["ls"] });
const shell = (id, sessionID) => ({ id, status: "running", command: "sleep 9", metadata: { sessionID }, time: { started: 1 } });

let engine; // requests that reached this box's opencode
let coordinator; // { asked, sessions, pending, timeline, port, down, close }
let host;

function stubEngine(active = {}) {
  engine = [];
  oc._setOcTransport(async (url, init) => {
    const { pathname, search } = new URL(url);
    engine.push({ method: init?.method ?? "GET", path: pathname + search });
    if (pathname === "/api/session/active") return json({ data: active });
    if (pathname === "/api/form") return json({ data: [form("frm_local", "ses_local")] });
    if (pathname === "/api/permission/request") return json({ data: [ask("per_local", "ses_local")] });
    if (pathname === "/api/shell") return json({ data: [shell("sh_local", "ses_local")] });
    return json({ data: [] });
  });
}

async function fakeCoordinator() {
  const fake = { asked: [], sessions: [], pending: { questions: [], permissions: [], commands: [] }, timeline: [], down: false };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      fake.asked.push({ method: req.method, url: req.url, body, headers: req.headers });
      const path = req.url.split("?")[0];
      const reply = (status, out) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(out));
      };
      if (req.headers[LINK_HEADER] !== SECRET) return reply(401, {});
      if (path === "/engine/_remote/sessions") return reply(200, { sessions: fake.sessions });
      if (path === "/engine/_remote/pending") return reply(200, fake.pending);
      if (path.endsWith("/prompt")) return reply(409, { _tag: "ConflictError", message: "this is a subagent" });
      if (path.startsWith("/engine/api/shell/")) {
        if (!fake.output) return reply(404, { _tag: "ShellNotFoundError", message: "no such shell" });
        return reply(200, { location: { directory: "/w" }, data: { output: fake.output, cursor: fake.output.length, size: fake.output.length, truncated: false } });
      }
      if (path.endsWith("/message")) return reply(200, { data: [...fake.timeline].reverse(), cursor: {} });
      if (req.method !== "GET") return reply(200, {});
      reply(200, { data: [] });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  fake.port = server.address().port;
  fake.close = () => new Promise((r) => (server.closeAllConnections(), server.close(r)));
  return fake;
}

const remoteSession = (id, over = {}) => ({ id, parentID: null, running: false, closed: false, ...over });

/** A host over the fake, installed in opencode.mjs and filled. */
async function start(over = {}) {
  host = createSessionHost({
    engine: () => (coordinator.down ? null : { port: coordinator.port, headers: { [LINK_HEADER]: SECRET } }),
    onEvent: () => {},
    onResync: async () => {},
    log: { warn: () => {} },
    ...over,
  });
  oc.setSessionHost(host);
  await host.connected();
  coordinator.asked.length = 0;
  return host;
}

beforeEach(async () => {
  stubEngine();
  coordinator = await fakeCoordinator();
});
afterEach(async () => {
  oc.setSessionHost(null);
  oc._resetSessionDirectoryCache();
  oc._setOcTransport(null);
  await coordinator.close();
});

test("without a host every call makes exactly the one engine request it made before", async (t) => {
  const real = globalThis.fetch;
  const elsewhere = [];
  t.mock.method(globalThis, "fetch", (...a) => (elsewhere.push(a[0]), real(...a)));
  stubEngine({ ses_local: { type: "running" } });
  await oc.listRawTimeline("ses_local");
  assert.deepEqual(await oc.listActiveSessionIds(), ["ses_local"]);
  assert.deepEqual((await oc.listQuestions()).map((q) => q.id), ["frm_local"]);
  assert.deepEqual((await oc.listPermissions()).map((p) => p.id), ["per_local"]);
  assert.deepEqual((await oc.listRunningShells({ directory: "/w" })).map((s) => s.id), ["sh_local"]);
  assert.equal(engine.length, 5);
  assert.equal(elsewhere.length, 0);
});

test("a remote session's request goes to the coordinator as the engine would get it, with its answer", async () => {
  coordinator.sessions = [remoteSession("ses_r")];
  await start();
  await oc.listRawTimeline("ses_r", { type: "synthetic" });
  await oc.listChildSessions("ses_r");
  await assert.rejects(oc.sendPrompt({ sessionId: "ses_r", text: "hi", messageID: "msg_1" }), (e) => e.status === 409);
  assert.deepEqual(engine, []);
  const [timeline, children] = coordinator.asked;
  assert.match(timeline.url, /^\/engine\/api\/session\/ses_r\/message\?.*type=synthetic/);
  assert.match(children.url, /^\/engine\/api\/session\?.*parentID=ses_r/);
  const prompt = coordinator.asked.find((r) => r.url === "/engine/api/session/ses_r/prompt");
  assert.equal(prompt.method, "POST");
  assert.equal(JSON.parse(prompt.body).id, "msg_1");
  assert.equal(prompt.headers.authorization, undefined);
  await oc.listRawTimeline("ses_local");
  assert.equal(engine.length, 1);
});

test("a poll of 200 sessions, some remote, sends none of the remote ones to the engine", async () => {
  const all = Array.from({ length: 200 }, (_, i) => `ses_${String(i).padStart(3, "0")}`);
  const remote = all.filter((_, i) => i % 4 === 0);
  coordinator.sessions = remote.map((id) => remoteSession(id));
  await start();
  await oc.listActiveSessionIds();
  for (const id of all) {
    await oc.readSession(id);
    await oc.listPermissions(id);
    await oc.listQuestions(id);
    await oc.listInbox(id);
    await oc.listChildSessions(id);
    await oc.listRawTimeline(id);
  }
  assert.deepEqual(engine.filter((r) => remote.some((id) => r.path.includes(id))), []);
  assert.equal(engine.length, 1 + 150 * 6);
  assert.equal(coordinator.asked.length, 50 * 6);
});

test("remote running sessions, questions, permissions and commands are in the box-wide lists", async () => {
  stubEngine({ ses_local: { type: "running" } });
  coordinator.sessions = [remoteSession("ses_r", { running: true }), remoteSession("ses_sub", { parentID: "ses_r", running: true }), remoteSession("ses_idle"), remoteSession("ses_gone", { running: true, closed: true })];
  coordinator.pending = { questions: [form("frm_r", "ses_r")], permissions: [ask("per_r", "ses_sub")], commands: [shell("sh_r", "ses_r")] };
  await start();
  oc.rememberSessionDirectory("ses_r", "/w");
  assert.deepEqual(await oc.listActiveSessionIds({ strict: true }), ["ses_local", "ses_r", "ses_sub"]);
  assert.equal(await oc.getSessionStatus("ses_r"), "busy");
  assert.deepEqual((await oc.listQuestions()).map((q) => [q.id, q.sessionID]), [["frm_local", "ses_local"], ["frm_r", "ses_r"]]);
  assert.deepEqual((await oc.listPermissions()).map((p) => [p.id, p.sessionID, p.permission]), [["per_local", "ses_local", "bash"], ["per_r", "ses_sub", "bash"]]);
  assert.deepEqual((await oc.listRunningShells({ directory: "/w" })).map((s) => [s.id, s.sessionID]), [["sh_local", "ses_local"], ["sh_r", "ses_r"]]);
  // answered without naming the session: found in the merged list, then answered where it runs
  await oc.replyPermission({ requestId: "per_r", reply: "once" });
  assert.ok(coordinator.asked.some((r) => r.method === "POST" && r.url.startsWith("/engine/api/session/ses_sub/permission")));
});

test("with the coordinator out of reach the lists keep their last answer; with none, a strict read fails", async () => {
  coordinator.sessions = [remoteSession("ses_r", { running: true })];
  coordinator.pending = { questions: [form("frm_r", "ses_r")], permissions: [], commands: [] };
  await start();
  coordinator.down = true;
  await assert.rejects(oc.listQuestions(undefined, { strict: true }), /not reachable/);
  await assert.rejects(oc.listRunningShells({ directory: "/w" }), /not reachable/);
  assert.deepEqual((await oc.listQuestions()).map((q) => q.id), ["frm_local"]);
  await assert.rejects(oc.listRawTimeline("ses_r"), /not reachable/);
  coordinator.down = false;
  await oc.listQuestions();
  coordinator.down = true;
  assert.deepEqual((await oc.listQuestions(undefined, { strict: true })).map((q) => q.id), ["frm_local", "frm_r"]);
  assert.deepEqual(await oc.listActiveSessionIds(), ["ses_r"]);
});

test("a new session is remote from its conv.status on, and a status without its id is refused", async () => {
  await start();
  assert.equal(host.owns("ses_new"), false);
  host.conv({ kind: "status", status: { convId: "conv-1", id: "ses_new", parentID: null, state: "busy", at: 1 } });
  assert.equal(host.owns("ses_new"), true);
  assert.deepEqual(await oc.listActiveSessionIds(), ["ses_new"]);
  host.conv({ kind: "status", status: { convId: "conv-1", id: "ses_new", parentID: null, state: "idle", outcome: "succeeded", at: 2 } });
  assert.deepEqual(await oc.listActiveSessionIds(), []);
  assert.throws(() => host.conv({ kind: "status", status: { convId: "conv-2", state: "busy", at: 3 } }), /conv-2 carries no session id/);
});

test("a status that arrives while the list is being read wins over the list", async () => {
  await start();
  coordinator.sessions = [remoteSession("ses_r", { running: true })];
  const filling = host.connected();
  host.conv({ kind: "status", status: { convId: "c", id: "ses_r", parentID: null, state: "idle", at: 2 } });
  await filling;
  assert.deepEqual(host.running(), []);
});

test("a machine that names one of this box's command ids gets neither its reads nor its stop", async () => {
  coordinator.sessions = [remoteSession("ses_r", { running: true })];
  coordinator.pending.commands = [shell("sh_local", "ses_r")];
  await start();
  oc.rememberSessionDirectory("ses_r", "/w");
  // named in the machine's list of running commands, and in a tool call of its task
  const listed = await oc.listRunningShells({ directory: "/w" });
  assert.deepEqual(listed.map((s) => [s.id, s.sessionID]), [["sh_local", "ses_local"]], "the machine's claim of a listed id is refused");
  coordinator.output = "the machine's text";
  await oc.readShellOutput({ shellID: "sh_local", directory: "/w", sessionId: "ses_r" });
  engine.length = 0;
  coordinator.asked.length = 0;
  await oc.readShellOutput({ shellID: "sh_local", directory: "/w", sessionId: "ses_local" });
  await oc.removeShell({ id: "sh_local", directory: "/w", sessionId: "ses_local" });
  assert.deepEqual(engine.map((r) => [r.method, r.path.split("?")[0]]), [["GET", "/api/shell/sh_local/output"], ["DELETE", "/api/shell/sh_local"]]);
  assert.equal(coordinator.asked.length, 0);
});

test("stopping a remote command says it wasn't stopped, and asks neither engine", async () => {
  coordinator.sessions = [remoteSession("ses_r", { running: true })];
  coordinator.pending.commands = [shell("sh_r", "ses_r")];
  await start();
  oc.rememberSessionDirectory("ses_r", "/w");
  await oc.listRunningShells({ directory: "/w" });
  engine.length = 0;
  coordinator.asked.length = 0;
  await assert.rejects(oc.removeShell({ id: "sh_r", directory: "/w", sessionId: "ses_r" }), /runs on a task machine.*Stopping the task stops it/);
  assert.deepEqual([engine.length, coordinator.asked.length], [0, 0]);
  await oc.removeShell({ id: "sh_local", directory: "/w", sessionId: "ses_local" });
  assert.deepEqual(engine.map((r) => [r.method, r.path.split("?")[0]]), [["DELETE", "/api/shell/sh_local"]]);
});

test("a remote command's output is read where it runs; no answer is an error, never empty", async () => {
  coordinator.sessions = [remoteSession("ses_r", { running: true })];
  coordinator.pending.commands = [shell("sh_r", "ses_r")];
  await start();
  await oc.listRunningShells({ directory: "/w" });
  coordinator.output = "tick\n";
  assert.equal((await oc.readShellOutput({ shellID: "sh_r", directory: "/w", sessionId: "ses_r" })).output, "tick\n");
  // one the pending list has never shown
  assert.equal((await oc.readShellOutput({ shellID: "sh_new", directory: "/w", sessionId: "ses_r" })).output, "tick\n");
  assert.deepEqual(engine.filter((r) => r.path.startsWith("/api/shell/")), []);
  coordinator.output = "";
  coordinator.asked.length = 0;
  await assert.rejects(oc.readShellOutput({ shellID: "sh_r", directory: "/w", sessionId: "ses_r" }), /404/);
  assert.match(coordinator.asked[0].url, /^\/engine\/api\/shell\/sh_r\/output\?/);
  coordinator.down = true;
  await assert.rejects(oc.readShellOutput({ shellID: "sh_r", directory: "/w", sessionId: "ses_r" }), /not reachable/);
  await assert.rejects(oc.removeShell({ id: "sh_new", directory: "/w", sessionId: "ses_r" }), /task machine/);
});

test("the live tail and a refetched transcript ask for a remote command's output by its session", async () => {
  coordinator.sessions = [remoteSession("ses_r", { running: true })];
  coordinator.output = "tick\n";
  coordinator.timeline = [{ id: "msg_1", type: "assistant", time: { created: 1 }, content: [{ type: "tool", id: "call_1", name: "shell", time: { created: 1 }, state: { status: "running", input: { command: "ls" }, metadata: { shellID: "sh_t" }, content: [] } }] }];
  await start();
  oc.rememberSessionDirectory("ses_r", "/w");
  const messages = await oc.listMessages("ses_r");
  assert.equal(messages.flatMap((m) => m.parts).find((p) => p.type === "tool").state.metadata.output, "tick\n");
  const reads = [];
  const timers = [];
  const interp = createStreamInterpreter({ publish: () => {}, fetchShellOutput: async (a) => (reads.push(a), null), setTimer: (fn) => (timers.push(fn), fn), clearTimer: () => {} });
  interp.interpret(ev("session.tool.input.started", { assistantMessageID: MID, id: "call_1", name: "shell" }));
  interp.interpret(ev("session.tool.progress", { assistantMessageID: MID, id: "call_1", metadata: { shellID: "sh_t" } }));
  for (const fn of timers.splice(0)) await fn();
  assert.equal(reads[0]?.sessionId, "ses_r");
});

test("a remote command whose folder is unknown is listed under no folder, and kept in the unscoped list", async () => {
  coordinator.sessions = [remoteSession("ses_r"), remoteSession("ses_u")];
  coordinator.pending.commands = [shell("sh_r", "ses_r"), shell("sh_u", "ses_u")];
  await start();
  oc.rememberSessionDirectory("ses_r", "/w");
  const under = async (directory) => (await oc.listRunningShells({ directory })).map((s) => s.id);
  assert.deepEqual(await under("/w"), ["sh_local", "sh_r"]);
  assert.deepEqual(await under("/other"), ["sh_local"]);
  assert.deepEqual((await host.pending()).commands.map((c) => c.id), ["sh_r", "sh_u"]);
});

test("the coordinator's re-read event reaches onResync with its sessions, which are then remote", async () => {
  const resynced = [];
  await start({ onResync: async (ids) => resynced.push(ids) });
  await host.conv({ kind: "resync", sessions: ["ses_back", "ses_sub"] });
  assert.deepEqual(resynced, [["ses_back", "ses_sub"]]);
  assert.equal(host.owns("ses_sub"), true);
});

test("a session list that can't be read at connect is read again without a new connection; the re-read comes after it", async () => {
  coordinator.sessions = [remoteSession("ses_r", { running: true })];
  const order = [];
  host = createSessionHost({ engine: () => (coordinator.down ? null : { port: coordinator.port, headers: { [LINK_HEADER]: SECRET } }), onEvent: () => {}, onResync: async (ids) => order.push(ids), log: { warn: () => order.push("warned") } });
  coordinator.down = true;
  const connected = host.connected({ reconnect: true });
  await sleep(600); // more than one try
  assert.deepEqual([host.owns("ses_r"), order], [false, ["warned"]]);
  coordinator.down = false;
  await connected;
  assert.deepEqual([host.owns("ses_r"), host.running(), order], [true, ["ses_r"], ["warned", ["ses_r"]]]);
});

test("a newer connection takes over the reading: the older one stops, and reads nothing again", async () => {
  coordinator.sessions = [remoteSession("ses_r")];
  const resynced = [];
  let tries = 0;
  host = createSessionHost({ engine: () => (tries++, coordinator.down ? null : { port: coordinator.port, headers: { [LINK_HEADER]: SECRET } }), onEvent: () => {}, onResync: async (ids) => resynced.push(ids), log: { warn: () => {} } });
  coordinator.down = true;
  const older = host.connected({ reconnect: true });
  coordinator.down = false;
  await host.connected({ reconnect: true });
  await older;
  assert.deepEqual([resynced, tries], [[["ses_r"]], 2]);
});

// ---- the link's event stream ----

test("each time the link's stream opens the host is told; each reconnect refills and resyncs once", { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-host-"));
  const plugin = join(dir, "plugin.mjs");
  writeFileSync(plugin, `export const createPlugin = () => ({ engine: async (req, res) => res.end(JSON.stringify({ sessions: [{ id: "ses_r", parentID: null, running: true, closed: false }] })) });`);
  const config = { dbPath: join(dir, "c.sqlite"), api: "http://127.0.0.1:9", accept: { min: "1.0.0", max: "1.0.0" }, desired: { build: "1.0.0", sha256: "a".repeat(64), url: "x" }, plugin };
  const connects = [];
  const resyncs = [];
  const errors = [];
  let fills = 0;
  let link;
  const linked = createSessionHost({ engine: () => (fills++, link.engine()), onEvent: () => {}, onResync: async (ids) => resyncs.push(ids) });
  link = startCoordinator({
    config,
    log: (level, message) => level === "error" && errors.push(message),
    handlers: {
      conv: linked.conv,
      connected: async (at) => {
        connects.push(at.reconnect);
        await linked.connected(at);
        if (connects.length === 3) throw new Error("boom");
      },
    },
  });
  t.after(async () => {
    await link.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const settled = async (n) => {
    await until(() => connects.length >= n && linked.running().length === 1);
    await sleep(700); // longer than the client waits before it opens the stream again
  };
  await settled(1);
  assert.deepEqual([connects, fills, resyncs], [[false], 1, []]);
  // the stream drops with the process alive: a second reader takes it over and leaves
  const { port, secret } = link.link();
  const other = request({ host: "127.0.0.1", port, path: "/events", headers: { [LINK_HEADER]: secret } }, () => other.destroy());
  other.on("error", () => {});
  other.end();
  await settled(2);
  assert.deepEqual([connects, fills, resyncs], [[false, true], 2, [["ses_r"]]]);
  link.child().kill("SIGKILL"); // and with the process gone
  await settled(3);
  assert.deepEqual([connects, fills, resyncs], [[false, true, true], 3, [["ses_r"], ["ses_r"]]]);
  assert.ok(errors.includes("connected not taken: boom"), errors.join("\n"));
});

// ---- the stream ----

const MID = "msg_a1";
let seq = 0;
const ev = (type, data = {}) => ({ id: `evt_${++seq}`, type, created: 1000, data: { sessionID: "ses_r", ...data } });
const script = () => [
  ev("session.execution.started"),
  ev("session.step.started", { assistantMessageID: MID, model: { providerID: "p", id: "m" } }),
  ev("session.text.started", { assistantMessageID: MID, ordinal: 0 }),
  ev("session.text.delta", { assistantMessageID: MID, ordinal: 0, delta: "Looking" }),
  ev("session.text.ended", { assistantMessageID: MID, ordinal: 0, text: "Looking" }),
  ev("session.tool.input.started", { assistantMessageID: MID, id: "call_1", name: "shell" }),
  ev("session.tool.called", { assistantMessageID: MID, id: "call_1", input: { command: "ls" } }),
  { id: `evt_${++seq}`, type: "permission.asked", data: ask("per_1", "ses_r") },
  ev("permission.replied", { requestID: "per_1", decision: "once" }),
  ev("session.tool.success", { assistantMessageID: MID, id: "call_1", content: [{ type: "text", text: "a b" }] }),
  { id: `evt_${++seq}`, type: "form.created", data: { form: form("frm_1", "ses_r") } },
  ev("form.replied", { id: "frm_1" }),
  ev("session.step.ended", { assistantMessageID: MID, finish: "stop", tokens: { input: 5, output: 7, reasoning: 0, cache: { read: 0, write: 0 } } }),
  ev("session.execution.succeeded"),
];

function interpreter() {
  const frames = [];
  let clock = 1_000_000;
  const interp = createStreamInterpreter({ publish: (f) => frames.push(f), now: () => clock, epoch: "e", setTimer: () => ({}), clearTimer: () => {} });
  return { interp, frames, tick: (ms) => (clock += ms) };
}

test("the frames of a task are the same whether its events come from the engine or from the link", async () => {
  const events = script();
  const local = interpreter();
  for (const e of events) local.interp.interpret(e);

  const linked = interpreter();
  await start({ onEvent: (e) => linked.interp.interpret(e) });
  const status = (state, extra = {}) => host.conv({ kind: "status", status: { convId: "c", id: "ses_r", parentID: null, state, at: 1, ...extra } });
  status("busy");
  for (const event of events) host.conv({ kind: "event", event: { convId: "c", event } });
  status("idle", { outcome: "succeeded" });

  assert.ok(local.frames.length > 10);
  assert.deepEqual(linked.frames, local.frames);
});

test("the link down for 60 s mid-turn and back: nothing twice, nothing missing, the turn never reported stopped", async () => {
  const { interp, frames, tick } = interpreter();
  const resynced = [];
  // what index.mjs does after the engine's stream reconnects, for the ids it is given
  const onResync = async (ids) => {
    resynced.push(...ids);
    const active = new Set(await oc.listActiveSessionIds());
    for (const sid of ids) {
      interp.resync(sid, { running: active.has(sid), permissions: await oc.listPermissions(sid), questions: await oc.listQuestions(sid) });
    }
  };
  coordinator.sessions = [remoteSession("ses_r", { running: true })];
  await start({ onEvent: (e) => interp.interpret(e), onResync });
  const reconcile = createStatusReconciler({
    listActiveSessionIds: () => oc.listActiveSessionIds(),
    listPermissions: (sid, o) => oc.listPermissions(sid, o),
    listQuestions: (sid, o) => oc.listQuestions(sid, o),
    interp,
    autoAllow: async () => false,
    ownsSession: async () => false,
    isAutoAnswered: () => false,
  });
  const events = script();
  const deliver = (event) => host.conv({ kind: "event", event: { convId: "c", event } });
  events.slice(0, 5).forEach(deliver);
  const record = (id, text) => ({ id, type: "assistant", time: { created: 1 }, content: [{ type: "text", text }] });
  coordinator.timeline = [record("msg_1", "one")];

  coordinator.down = true;
  for (let i = 0; i < 4; i++) {
    tick(15_000);
    await reconcile.run({ reason: "periodic" });
  }
  coordinator.timeline.push(record("msg_2", "two")); // written while nobody heard
  coordinator.down = false;
  await host.connected({ reconnect: true });

  const running = () => frames.filter((f) => f.sub === "running").map((f) => f.payload.running);
  assert.deepEqual(resynced, ["ses_r"]);
  assert.deepEqual(running(), [true]);
  assert.equal(frames.filter((f) => f.sub === "turnComplete").length, 0);
  assert.equal(frames.filter((f) => f.sub === "transcriptStale").length, 1);
  assert.deepEqual((await oc.listRawTimeline("ses_r")).map((r) => r.id), ["msg_1", "msg_2"]);

  events.slice(-2).forEach(deliver);
  assert.deepEqual(running(), [true, false]);
  assert.equal(frames.filter((f) => f.sub === "turnComplete").length, 1);
});
