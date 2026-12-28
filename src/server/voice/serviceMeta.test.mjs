// The adapter against a fake Meta socket (spec §5.3).
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { openVoiceService } from "./serviceMeta.mjs";

const KEY = "sk-secret-meta-key-123";

class FakeSocket extends EventEmitter {
  readyState = 1;
  sent = [];
  closedWith = null;
  send(data) { this.sent.push(JSON.parse(data)); }
  close(code) {
    this.closedWith = code;
    this.readyState = 3;
    queueMicrotask(() => this.emit("close", code));
  }
  terminate() { this.close(1006); }
  /** What Meta sends. */
  event(type, fields = {}) { this.emit("message", JSON.stringify({ event_id: "e", type, message: { type, ...fields } })); }
  types() { return this.sent.map((m) => m.type ?? "handshake"); }
}

function timers() {
  const list = [];
  return {
    setTimer: (fn, ms) => { const t = { fn, ms, done: false }; list.push(t); return t; },
    clearTimer: (t) => { if (t) t.done = true; },
    fire(ms) { for (const t of list.filter((t) => !t.done && t.ms === ms)) { t.done = true; t.fn(); } },
  };
}

function recorder() {
  const log = [];
  const on = {};
  for (const name of ["speechStart", "speechEnd", "words", "turnEnd", "audio", "sayDone", "problem", "closed"]) on[name] = (arg) => log.push([name, arg]);
  return { log, on, of: (name) => log.filter((e) => e[0] === name).map((e) => e[1]) };
}

async function open({ names = ["Harbor", "Cedar Notes"] } = {}) {
  const socket = new FakeSocket();
  const rec = recorder();
  const clock = timers();
  let now = 1000;
  const opening = openVoiceService({ key: KEY, names, on: rec.on, connect: () => socket, ...clock, now: () => now });
  socket.emit("open");
  socket.event("session.created");
  const service = await opening;
  return { socket, rec, clock, service, tick: (ms) => (now += ms) };
}

const audio = (n) => Buffer.alloc(n, 1).toString("base64");

test("the handshake holds replies, ends turns after 600 ms, sets no delegation and no voice, and says who the projects are", async () => {
  const { socket } = await open();
  const hello = socket.sent[0];
  assert.equal(hello.model, "muse-realtime-voice-1.0");
  assert.equal(hello.authorization.access_token, KEY);
  const pcm = { type: "audio/pcm", rate: 24000 };
  assert.deepEqual(hello.session.audio, {
    input: { format: pcm, turn_detection: { create_response: false, vad_settings: { type: "native_vad", endpointing_delay_ms: 600 } } },
    output: { format: pcm },
  });
  assert.equal("delegation" in hello.session, false);
  assert.match(hello.session.instructions, /Speak only when an instruction tells you to\..*Harbor, Cedar Notes/s);
});

test("audio goes as input_audio_buffer.append", async () => {
  const { socket, service } = await open();
  service.audio(Buffer.from([1, 2, 3, 4]));
  assert.deepEqual(socket.sent.at(-1).message, { type: "input_audio_buffer.append", audio: Buffer.from([1, 2, 3, 4]).toString("base64") });
});

test("words arrive as they grow, and the turn ends once, with what was heard", async () => {
  const { socket, rec } = await open();
  socket.event("input_audio_buffer.speech_started");
  socket.event("conversation.item.input_audio_transcription.delta", { item_id: "i1", delta: "Open " });
  socket.event("conversation.item.input_audio_transcription.delta", { item_id: "i1", delta: "Harbor" });
  socket.event("input_audio_buffer.speech_stopped");
  socket.event("input_audio_buffer.committed", { item_id: "i1" });
  socket.event("conversation.item.input_audio_transcription.completed", { item_id: "i1", transcript: "Open harbour." });
  assert.deepEqual(rec.of("words"), [{ turn: 1, text: "Open ", final: false }, { turn: 1, text: "Open Harbor", final: false }]);
  assert.deepEqual(rec.of("turnEnd"), [{ turn: 1 }]);
  assert.equal(rec.of("speechStart").length, 1);
  assert.equal(rec.of("speechEnd").length, 1);
});

test("with no words at the end of the turn it waits 1.5 s for the final ones", async () => {
  const { socket, rec, clock } = await open();
  socket.event("input_audio_buffer.speech_started");
  socket.event("input_audio_buffer.committed", { item_id: "i1" });
  assert.deepEqual(rec.of("turnEnd"), []);
  socket.event("conversation.item.input_audio_transcription.completed", { item_id: "i1", transcript: "Go back." });
  assert.deepEqual(rec.of("words"), [{ turn: 1, text: "Go back.", final: true }]);
  assert.deepEqual(rec.of("turnEnd"), [{ turn: 1 }]);
  clock.fire(1500);
  assert.equal(rec.of("turnEnd").length, 1);

  socket.event("input_audio_buffer.speech_started");
  socket.event("input_audio_buffer.committed", { item_id: "i2" });
  clock.fire(1500);
  assert.deepEqual(rec.of("turnEnd"), [{ turn: 1 }, { turn: 2 }]);
  socket.event("conversation.item.input_audio_transcription.completed", { item_id: "i2", transcript: "too late" });
  assert.equal(rec.of("words").length, 1);
});

test("say: one developer instruction with the text between markers, then response.create; its audio and its end come back", async () => {
  const { socket, rec, service } = await open();
  service.say("s1", "Harbor is open.");
  const [item, create] = socket.sent.slice(-2);
  assert.equal(item.type, "conversation.item.create");
  assert.equal(item.message.item.role, "developer");
  assert.match(item.message.item.content[0].text, /<<<\nHarbor is open\.\n>>>/);
  assert.equal(create.type, "response.create");
  socket.event("response.created", { response: { id: "r1" } });
  socket.event("response.output_audio.delta", { delta: audio(4) });
  socket.event("response.output_audio_transcript.done", { transcript: "Harbor is open." });
  socket.event("response.done", { response: { id: "r1", status: "completed" } });
  assert.equal(rec.of("audio").length, 1);
  assert.deepEqual(rec.of("sayDone"), [{ id: "s1", spoken: "Harbor is open.", cut: false }]);
});

test("audio of a reply say didn't ask for is dropped", async () => {
  const { socket, rec } = await open();
  socket.event("response.created", { response: { id: "rx" } });
  socket.event("response.output_audio.delta", { delta: audio(4) });
  socket.event("response.done", { response: { id: "rx", status: "completed" } });
  assert.deepEqual(rec.of("audio"), []);
  assert.deepEqual(rec.of("sayDone"), []);
});

test("hush cancels the sentence, drops what still comes and ends it as cut", async () => {
  const { socket, rec, service } = await open();
  service.say("s1", "Harbor is open.");
  socket.event("response.created", { response: { id: "r1" } });
  service.hush();
  assert.equal(socket.sent.at(-1).type, "response.cancel");
  socket.event("response.output_audio.delta", { delta: audio(4) });
  socket.event("response.done", { response: { id: "r1", status: "cancelled" } });
  assert.deepEqual(rec.of("audio"), []);
  assert.deepEqual(rec.of("sayDone"), [{ id: "s1", spoken: "", cut: true }]);
});

test("speaking over Manta drops the rest of the sentence", async () => {
  const { socket, rec, service } = await open();
  service.say("s1", "Harbor is open.");
  socket.event("response.created", { response: { id: "r1" } });
  socket.event("input_audio_buffer.speech_started");
  socket.event("response.output_audio.delta", { delta: audio(4) });
  socket.event("response.done", { response: { id: "r1", status: "cancelled" } });
  assert.deepEqual(rec.of("audio"), []);
  assert.deepEqual(rec.of("sayDone"), [{ id: "s1", spoken: "", cut: true }]);
});

test("a rejected instruction is never spoken as something else: the reply is cancelled and the sentence cut", async () => {
  const { socket, rec, service } = await open();
  service.say("s1", "Harbor is open.");
  const [item] = socket.sent.slice(-2);
  socket.event("error", { error: { type: "invalid_request_error", message: "too long", event_id: item.event_id } });
  socket.event("response.created", { response: { id: "r1" } });
  socket.event("response.output_audio.delta", { delta: audio(4) });
  socket.event("response.done", { response: { id: "r1", status: "cancelled" } });
  assert.deepEqual(rec.of("audio"), []);
  assert.equal(rec.of("sayDone").length, 1);
  assert.equal(rec.of("sayDone")[0].cut, true);
  assert.equal(rec.of("problem").length, 1);
});

test("a reply that never starts ends as cut, and says so", async () => {
  const { rec, clock, service } = await open();
  service.say("s1", "Harbor is open.");
  clock.fire(15000);
  assert.deepEqual(rec.of("sayDone"), [{ id: "s1", spoken: "", cut: true }]);
  assert.equal(rec.of("problem").length, 1);
});

test("a refused handshake rejects, and the key is in no error", async () => {
  const socket = new FakeSocket();
  const rec = recorder();
  const opening = openVoiceService({ key: KEY, names: [], on: rec.on, connect: () => socket });
  socket.emit("open");
  socket.event("error", { error: { type: "invalid_request_error", message: `bad key ${KEY}`, param: "authorization.access_token" } });
  socket.close(1008);
  await assert.rejects(opening, (e) => e.code === "refused" && !e.message.includes(KEY) && /bad key \[key\]/.test(e.message));
  assert.ok(!JSON.stringify(rec.log).includes(KEY));
});

test("a socket error before the session is a lost service, and the key is not in it", async () => {
  const socket = new FakeSocket();
  const opening = openVoiceService({ key: KEY, names: [], on: recorder().on, connect: () => socket });
  socket.emit("error", new Error(`connect failed for ${KEY}`));
  await assert.rejects(opening, (e) => e.code === "lost" && !e.message.includes(KEY));
});

test("a drop is reported as lost, a rate limit as limit, with the key filtered", async () => {
  for (const [close, code] of [[1011, "lost"], [1006, "lost"], [1013, "limit"], [1008, "refused"]]) {
    const { socket, rec } = await open();
    socket.event("error", { error: { type: "server_error", message: `oops ${KEY}` } });
    socket.emit("close", close);
    assert.equal(rec.of("closed").length, 1, String(close));
    assert.equal(rec.of("closed")[0].code, code, String(close));
    assert.ok(!JSON.stringify(rec.log).includes(KEY));
  }
});

test("close ends it quietly, and seconds() counts the billed time until then", async () => {
  const { rec, service, tick } = await open();
  tick(90_000);
  assert.equal(service.seconds(), 90);
  await service.close();
  tick(60_000);
  assert.equal(service.seconds(), 90);
  assert.deepEqual(rec.of("closed"), []);
});
