// Voice as the box runs it: availability, and a call over a real WebSocket with the service and the model faked (spec §5, §10 "Off").
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { MAX_PAYLOAD_BYTES, parseToWindow } from "../../shared/voiceWire.mjs";
import { authorizationForRequest, queryTokenAllowedForPath } from "../auth.mjs";
import { buildHandlers, dispatch } from "../rpc.mjs";
import { answerWriter, createVoice, patientIds, readVoiceKey } from "./wiring.mjs";

const HELLO = { t: "hello", v: 1, screen: { view: "home", project: null, page: null } };
const quiet = { write: async () => {} };

async function box({ voiceMode = "on", key = "k", opened = [], rpcs = {}, choose, readers, audio = false } = {}) {
  let on;
  const voice = createVoice({
    configGet: async () => ({ voiceMode }),
    readKey: () => key,
    rpc: async (channel, arg) => {
      if (channel === "work:home") return { projects: [{ slug: "harbor", name: "Harbor", status: "idle" }] };
      return rpcs[channel](arg);
    },
    summaryOf: async () => null,
    openService: async (a) => {
      opened.push(a);
      on = a.on;
      const say = (id) => queueMicrotask(() => {
        if (audio) on.audio(Buffer.alloc(4));
        on.sayDone({ id });
      });
      return { audio() {}, say, hush() {}, close: async () => {}, seconds: () => 1 };
    },
    choose,
    readers,
    log: quiet,
  });
  const server = createServer();
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES });
  server.on("upgrade", (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => void voice.accept(ws)));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { voice, server, url: `ws://127.0.0.1:${server.address().port}/voice`, on: () => on, close: () => { wss.close(); server.close(); } };
}

async function client(url) {
  const ws = new WebSocket(url);
  const got = [];
  ws.on("message", (data, isBinary) => isBinary || got.push(parseToWindow(data.toString())));
  await once(ws, "open");
  const until = async (match) => {
    while (!got.some(match)) await once(ws, "message");
    return got.find(match);
  };
  return { ws, got, until, send: (m) => ws.send(JSON.stringify(m)) };
}

test("off: the call ends with `off` and nothing connects outside", async () => {
  const opened = [];
  for (const voiceMode of [undefined, "off", "ON", true]) {
    const b = await box({ voiceMode: voiceMode === undefined ? "nope" : voiceMode, opened });
    const c = await client(b.url);
    c.send(HELLO);
    assert.deepEqual(await c.until((m) => m.t === "ended"), { t: "ended", code: "off", message: "Voice mode is off on this box." });
    await once(c.ws, "close");
    assert.deepEqual(await b.voice.status(), { available: false, reason: "off" });
    b.close();
  }
  assert.equal(opened.length, 0);
});

test("no key: not available, and the call ends with `no_key`", async () => {
  const opened = [];
  const b = await box({ key: null, opened });
  assert.deepEqual(await b.voice.status(), { available: false, reason: "no_key" });
  const c = await client(b.url);
  assert.equal((await c.until((m) => m.t === "ended")).code, "no_key");
  assert.equal(opened.length, 0);
  b.close();
});

test("a call over the socket: hello sent at once is heard, typed words run a command, and shutdown says so", async () => {
  const choose = async ({ key }) => {
    assert.equal(key, "k");
    return { output: [{ type: "function_call", name: "open_project", arguments: '{"project":"Harbor"}' }] };
  };
  const b = await box({ choose });
  assert.deepEqual(await b.voice.status(), { available: true });
  const c = await client(b.url);
  c.send(HELLO);
  await c.until((m) => m.t === "ready");
  c.send({ t: "text", id: "t1", text: "Open Harbor" });
  const act = await c.until((m) => m.t === "do");
  assert.deepEqual([act.name, act.args], ["open_project", { project: "harbor" }]);
  c.send({ t: "did", id: act.id, ok: true });
  await c.until((m) => m.t === "said" && m.text.endsWith("Harbor is open."));
  await b.voice.close();
  assert.equal((await c.until((m) => m.t === "ended")).code, "box_stopping");
  b.close();
});

test("news is offered to the live call, and is heard once the window has played it", async () => {
  const readers = { redactor: async () => ({ redact: async (text) => ({ text }) }) };
  const b = await box({ readers, audio: true });
  const from = () => ({ signal: new AbortController().signal, project: async () => null, madeUpTitle: true });
  const news = { title: "Notification", body: "The copy finished." };
  assert.equal(b.voice.offer(news, from()), null);
  const c = await client(b.url);
  c.send(HELLO);
  await c.until((m) => m.t === "ready");
  const heard = b.voice.offer(news, from());
  await c.until((m) => m.t === "said" && m.text === "The copy finished.");
  c.send({ t: "played" });
  assert.equal(await heard, true);
  await b.voice.close();
  assert.equal(b.voice.offer(news, from()), null);
  b.close();
});

test("the key is the shared secret only, and an unreadable store is no key", () => {
  const load = () => [{ scope: "project", key: "META_DEV_API_KEY", value: "p" }, { scope: "shared", key: "META_DEV_API_KEY", value: "s" }];
  assert.equal(readVoiceKey({ load }), "s");
  assert.equal(readVoiceKey({ load: () => [{ scope: "session", key: "META_DEV_API_KEY", value: "x" }] }), null);
  const warnings = [];
  assert.equal(readVoiceKey({ load: () => { throw new Error("bad json"); }, warn: (w) => warnings.push(w) }), null);
  assert.equal(warnings.length, 1);
});

test("/voice takes the token in the address, like /events", () => {
  assert.equal(queryTokenAllowedForPath("/voice"), true);
  assert.equal(authorizationForRequest("/voice", undefined, "abc"), "Bearer abc");
  assert.equal(authorizationForRequest("/voice", undefined, undefined), "");
});

test("voice:status is an rpc channel; a box without voice says off", async () => {
  const stub = new Proxy(function () {}, { get: (_t, p) => (p === "then" ? undefined : stub), apply: () => stub });
  const wired = buildHandlers({ tmux: stub, oc: stub, pty: stub, bus: stub, local: stub, voice: { status: async () => ({ available: true }) } });
  assert.deepEqual(await dispatch(wired, "voice:status", []), { available: true });
  const bare = buildHandlers({ tmux: stub, oc: stub, pty: stub, bus: stub, local: stub });
  assert.deepEqual(await dispatch(bare, "voice:status", []), { available: false, reason: "off" });
});

const SUMMARY = { providerID: "p", modelID: "m" };
const picked = async (listModels, { writer = async () => SUMMARY, warnings = [] } = {}) => answerWriter({ writer, listModels, warn: (w) => warnings.push(w) })("ses_a");
const listed = (providerID, ...variants) => async () => [{ providerID, id: "claude-sonnet-5-5", variants: variants.map((id) => ({ id })) }];

test("an answer is written by Sonnet 5.5 at low effort when the Summary model's provider lists it", async () => {
  assert.deepEqual(await picked(listed("p", "low", "high")), { providerID: "p", modelID: "claude-sonnet-5-5", variant: "low" });
  assert.deepEqual(await picked(listed("p", "high")), { providerID: "p", modelID: "claude-sonnet-5-5" });
});

test("else by the Summary model as it is, also when the list can't be read", async () => {
  assert.deepEqual(await picked(listed("another", "low")), SUMMARY);
  assert.deepEqual(await picked(async () => [{ providerID: "p", id: "m", variants: [{ id: "low" }] }]), SUMMARY);
  assert.equal(await picked(listed("p", "low"), { writer: async () => null }), null);
  const warnings = [];
  assert.deepEqual(await picked(async () => { throw new Error("down"); }, { warnings }), SUMMARY);
  assert.equal(warnings.length, 1);
});

test("the box's own sessions are asked for again while one is being registered, and a broken list still fails", async () => {
  let asked = 0;
  const busy = async () => {
    if (++asked < 4) throw new Error("provenance-timeout");
    return new Set(["ses_x"]);
  };
  assert.deepEqual([...(await patientIds(busy)())], ["ses_x"]);
  let t = 0;
  await assert.rejects(patientIds(async () => { t += 750; throw new Error("provenance-timeout"); }, { now: () => t })(), /provenance-timeout/);
  assert.ok(t >= 4000 && t < 6000, String(t));
  let broken = 0;
  await assert.rejects(patientIds(async () => { broken++; throw new Error("invalid-internal-provenance"); })(), /invalid/);
  assert.equal(broken, 1);
});

test("on a mockup, the second choice goes to the model with the voice key and 4 s, then the window presses", async () => {
  const asked = [];
  const call = (name, args) => ({ output: [{ type: "function_call", name, arguments: JSON.stringify(args) }] });
  const choose = async (request) => {
    asked.push(request);
    return request.body.tools.some((t) => t.name === "pick") ? call("pick", { id: "v1" }) : call("show_on_mockup", {});
  };
  const views = { choices: [{ name: "theme", label: "Theme", values: [{ value: "dark", label: "Dark theme" }] }], actions: [] };
  const b = await box({ choose, rpcs: { "artifacts:get": ({ id }) => ({ page: id === "art_v2" ? { views } : {} }) } });
  const c = await client(b.url);
  c.send({ ...HELLO, screen: { view: "page", project: "harbor", page: { id: "art_1", title: "Checkout", current: null, notes: [], shown: { id: "art_v2", controls: true } } } });
  await c.until((m) => m.t === "ready");
  c.send({ t: "text", id: "t1", text: "dark theme" });
  const act = await c.until((m) => m.t === "do");
  assert.deepEqual([act.name, act.args.id, act.args.press], ["show_on_mockup", "art_v2", { kind: "value", choice: "theme", value: "dark" }]);
  c.send({ t: "did", id: act.id, ok: true, data: { verdict: "done" } });
  await c.until((m) => m.t === "said" && m.text === "“Dark theme” is showing.");
  assert.deepEqual(asked.map((r) => [r.key, r.timeoutMs]), [["k", undefined], ["k", 4000]]);
  await b.voice.close();
  b.close();
});
