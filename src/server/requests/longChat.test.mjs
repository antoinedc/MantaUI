// A chat's tracking never stops because of its size or one message, and a message is never matched to a request made after it
// (tracker #294; pilot spec, "Long conversations").
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "./store.mjs";
import { createRequestsEngine } from "./engine.mjs";

const SID = "lead";
const nothing = (p) => (p.source.userMessageId ? { v: 1, intents: [] } : { v: 1, answers: [], unassignedReceiptIds: [] });
function world(t, reply = nothing, generate = null) {
  const dir = mkdtempSync(join(tmpdir(), "manta-cap-"));
  let clock = 1_000;
  const store = createRequestStore({ path: join(dir, "state.sqlite"), now: () => clock++ });
  const packets = [], warnings = [];
  const engine = createRequestsEngine({ store, now: () => clock++, warn: (...args) => warnings.push(args.join(" ")), classifySession: async () => "led",
    oc: { listMessagesSince: async () => ({ messages: [], records: [], hasMore: false }), getMessage: async () => null },
    resolveWriter: async () => ({ providerID: "f", modelID: "m" }),
    generate: generate ?? (async ({ instruction }) => { const p = JSON.parse(instruction.slice(instruction.indexOf("\nPACKET=") + 8)); packets.push(p); return JSON.stringify(reply(p)); }) });
  t.after(async () => { await engine.idle(); engine.stop(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.enroll({ sessionId: SID, projectSlug: "pilot-0123456789", enabled: true, sinceAt: 0 });
  const say = (id, text, createdAt) => { store.reserveHuman({ sessionId: SID, messageId: id, text, createdAt }); store.delivered({ sessionId: SID, messageId: id, origin: "user" }); };
  const ask = (id, text, createdAt) => { say(id, text, createdAt); return store.classify({ sessionId: SID, messageId: id, intents: [{ kind: "new", title: text.slice(0, 120), span: { start: 0, end: text.length, quote: text } }] })[0]; };
  const unsure = (id, text, createdAt) => { say(id, text, createdAt); return store.classify({ sessionId: SID, messageId: id, intents: [{ kind: "uncertain", span: { start: 0, end: text.length, quote: text } }] })[0]; };
  const answer = (id, completedAt, text = `Answer ${id}`) => store.rememberCompleted(SID, id, { messageId: id, parts: [{ partId: `${id}:text`, text, completedAt }], createdAt: completedAt - 1, completedAt, observedAt: completedAt });
  return { store, engine, packets, warnings, say, ask, unsure, answer, wait: (ms) => { clock += ms; }, event: () => engine.observeRaw({ type: "session.step.ended", data: { sessionID: SID } }) };
}

test("P1 a chat past 20 requests still reads a new message", async (t) => {
  const w = world(t);
  for (let i = 0; i < 25; i++) w.ask(`m${i}`, `Request ${i}`, 10 + i);
  w.say("new", "One more thing", 100);
  await w.event();
  assert.equal(w.store.unclassified(SID).length, 0);
});

test("P2 a message read late is never offered requests made after it", async (t) => {
  const w = world(t);
  w.ask("before", "Sort the table", 10);
  w.say("late", "Make it blue", 20);
  w.ask("after", "Write the release notes", 30);
  await w.event();
  assert.deepEqual(w.packets.find((p) => p.source.userMessageId === "late").candidates.map((c) => c.objective), ["Sort the table"]);
});

test("P3 a 60,000-character pasted log doesn't stop the messages after it, and is given up like any unreadable one", async (t) => {
  const w = world(t);
  w.say("huge", '"level":"info"\n'.repeat(4_000), 10); // accepted at intake; over 64 KB once escaped in the packet
  w.say("next", "Sort the table", 20);
  for (let i = 0; i < 3; i++) await w.event();
  assert.ok(w.packets.some((p) => p.source.userMessageId === "next"), "the next message is read");
  assert.equal(w.store.unclassified(SID).length, 0, "the large message is settled as no request");
  assert.ok(!w.packets.some((p) => p.source.userMessageId === "huge"), "and never sent to the model");
});

const intentPacket = (w, id) => w.packets.find((p) => p.source.userMessageId === id);
const answerPacket = (w, id) => w.packets.find((p) => p.source.messageId === id);
const state = (w) => w.store.enrollment(SID).tracking.state;

test("with 21 open clarifications the next message is still read, offered the 20 asked most recently before it", async (t) => {
  const w = world(t);
  for (let i = 0; i < 21; i++) w.unsure(`u${i}`, `Unsure ${i}`, 10 + i);
  w.say("new", "One more thing", 100);
  w.unsure("later", "Asked afterwards", 200);
  await w.event();
  assert.deepEqual(intentPacket(w, "new").pendingClarifications.map((c) => c.text), Array.from({ length: 20 }, (_, i) => `Unsure ${i + 1}`));
});

test("a 45 KB message in a chat with 20 long requests is read, offered only the most recently active requests that fit", async (t) => {
  const w = world(t);
  for (let i = 0; i < 20; i++) w.ask(`m${i}`, `Request ${i} ${"r".repeat(2_000)}`, 10 + i);
  w.say("big", "x".repeat(45_000), 100);
  await w.event();
  const offered = intentPacket(w, "big").candidates.map((c) => Number(c.objective.split(" ")[1])).sort((a, b) => a - b);
  assert.ok(offered.length > 0 && offered.length < 20, `${offered.length} offered`);
  // The requests were made in order on a rising clock, so the most recently active are the last ones.
  assert.deepEqual(offered, Array.from({ length: offered.length }, (_, i) => 20 - offered.length + i));
  assert.equal(w.store.unclassified(SID).length, 0);
  assert.ok(!w.warnings.some((x) => /gave up/.test(x)));
});

test("open clarifications too large to fit beside a small message don't get that message given up", async (t) => {
  const w = world(t);
  for (let i = 0; i < 3; i++) w.unsure(`u${i}`, `${i} ${"u".repeat(12_000)}`, 10 + i);
  w.say("small", "Sort the table", 100);
  await w.event();
  assert.deepEqual(intentPacket(w, "small")?.pendingClarifications.map((c) => c.text[0]), ["1", "2"], "read, without the oldest clarification");
});

test("of 60 unread messages the newest 50 are read oldest first and the other 10 are left as they are", async (t) => {
  const w = world(t);
  for (let i = 0; i < 60; i++) w.say(`m${String(i).padStart(2, "0")}`, `Message ${i}`, 10 + i);
  await w.event();
  await w.engine.idle();
  assert.deepEqual(w.packets.map((p) => p.source.text), Array.from({ length: 50 }, (_, i) => `Message ${i + 10}`));
  assert.equal(state(w), "current");
  for (let i = 0; i < 10; i++) assert.equal(w.store.intake(`m0${i}`).classification, null);
});

test("every unread message in the window is read before the answers, so an answer is offered the request its message made", async (t) => {
  const w = world(t, (p) => (p.source.userMessageId
    ? { v: 1, intents: [{ kind: "new", title: p.source.text, reason: "ask", requestId: null, resolvesIntakeId: null, span: { start: 0, end: p.source.text.length, quote: p.source.text } }] }
    : nothing(p)));
  for (let i = 0; i < 30; i++) w.say(`m${i}`, `Message ${i}`, 10 + i * 10);
  w.answer("a25", 265);
  await w.event();
  await w.engine.idle();
  assert.ok(answerPacket(w, "a25").requests.some((r) => r.objective === "Message 25"));
});

test("a finished answer is offered the 20 most recently active requests of when it finished", async (t) => {
  const w = world(t);
  for (let i = 0; i < 25; i++) w.ask(`m${i}`, `Request ${i}`, 10 + i);
  w.answer("a", 33);
  await w.event();
  assert.deepEqual(answerPacket(w, "a").requests.map((r) => r.objective).sort(), Array.from({ length: 20 }, (_, i) => `Request ${i + 4}`).sort());
});

test("an answer never asked about that finished before the last 50 messages is not asked about; a later one is", async (t) => {
  const w = world(t);
  for (let i = 0; i < 60; i++) w.ask(`m${i}`, `Request ${i}`, 10 + i * 10);
  w.answer("old", 105); // before message 10, the oldest of the last 50 (created at 110)
  w.answer("recent", 115);
  await w.event();
  assert.equal(answerPacket(w, "old"), undefined);
  assert.ok(answerPacket(w, "recent"));
  assert.equal(state(w), "current");
});

test("an answer too large to ask about is skipped, logged once, and doesn't hold the next answer", async (t) => {
  const w = world(t);
  w.ask("m", "Sort the table", 10);
  w.answer("huge", 20, "x".repeat(70_000));
  w.answer("next", 30);
  await w.event();
  await w.event();
  assert.equal(answerPacket(w, "huge"), undefined);
  assert.ok(answerPacket(w, "next"));
  assert.equal(state(w), "current");
  assert.equal(w.warnings.filter((x) => /huge/.test(x)).length, 1);
});

// The model that fails its first try, as the real one often does.
const asNew = (p) => ({ v: 1, intents: [{ kind: "new", title: p.source.text, reason: "ask", requestId: null, resolvesIntakeId: null, span: { start: 0, end: p.source.text.length, quote: p.source.text } }] });
const failing = (id, times = Infinity) => (p) => {
  if (p.source.userMessageId !== id) return nothing(p);
  if (times-- > 0) throw new Error("timeout");
  return asNew(p);
};

test("a retried older message doesn't replace the text a newer message gave the request", async (t) => {
  let failed = false;
  const w = world(t, (p) => {
    if (p.source.userMessageId === "m1" && !failed) { failed = true; throw new Error("timeout"); }
    if (!p.source.userMessageId || !p.candidates.length) return nothing(p);
    return { v: 1, intents: [{ ...asNew(p).intents[0], kind: "revise", requestId: p.candidates[0].request.requestId }] };
  });
  w.ask("m0", "Table", 10);
  w.say("m1", "Older wording", 20);
  w.say("m2", "Newer wording", 30);
  await w.event();
  w.wait(10_000);
  await w.event();
  assert.equal(w.store.unclassified(SID).length, 0);
  assert.deepEqual(w.store.attributionList(SID).asOf(Number.MAX_SAFE_INTEGER).map((r) => r.objective), ["Newer wording"]);
});

test("an answer waits for a message that fails once, then is asked with that message's request", async (t) => {
  const w = world(t, failing("m1", 1));
  w.ask("m0", "Sort the table", 10);
  w.answer("before", 15);
  w.say("m1", "Make it blue", 20);
  w.answer("after", 30);
  await w.event();
  assert.ok(answerPacket(w, "before"), "an answer that finished before the failed message doesn't wait");
  assert.equal(answerPacket(w, "after"), undefined);
  w.wait(10_000);
  await w.event();
  assert.deepEqual(answerPacket(w, "after").requests.map((r) => r.objective).sort(), ["Make it blue", "Sort the table"]);
});

test("an answer waits for a message that always fails only until that message is given up", async (t) => {
  const w = world(t, failing("m1"));
  w.ask("m0", "Sort the table", 10);
  w.say("m1", "Make it blue", 20);
  w.answer("after", 30);
  for (let i = 0; i < 5; i++) {
    await w.event();
    assert.equal(answerPacket(w, "after"), undefined);
    w.wait(400_000);
  }
  await w.event();
  assert.equal(w.store.unclassified(SID).length, 0);
  assert.deepEqual(answerPacket(w, "after").requests.map((r) => r.objective), ["Sort the table"]);
  assert.equal(state(w), "current");
});

test("other work runs between the answers of a pass, also when there is nothing to ask", async (t) => {
  const w = world(t);
  w.ask("m", "Sort the table", 10);
  for (let i = 0; i < 30; i++) w.answer(`a${i}`, 20 + i);
  await w.event();
  let turns = 0, running = true;
  const tick = () => { turns++; if (running) setImmediate(tick); };
  setImmediate(tick);
  await w.event();
  running = false;
  assert.ok(turns >= 30, `other work got ${turns} turns during 30 answers`);
});

// The configured writer can be slow: a question about 20 requests took it 28 s to over 2 minutes, one about a few 11 to 20 s.
const slowOnLong = (p) => { if (p.candidates?.length > 5) throw new Error("Request attribution timed out"); return nothing(p); };
const offeredTo = (w, id) => w.packets.filter((p) => p.source.userMessageId === id).map((p) => p.candidates.map((c) => c.objective));
const newestFive = Array.from({ length: 5 }, (_, i) => `Request ${i + 15}`);

test("a message that failed twice is asked about only the 5 most recently active requests, so it is read and not given up", async (t) => {
  const w = world(t, slowOnLong);
  for (let i = 0; i < 20; i++) w.ask(`m${i}`, `Request ${i}`, 10 + i);
  w.say("new", "One more thing", 100);
  for (let i = 0; i < 3; i++) { await w.event(); w.wait(400_000); }
  assert.deepEqual(offeredTo(w, "new").map((o) => o.length), [20, 20, 5]);
  assert.deepEqual(offeredTo(w, "new")[2].sort(), [...newestFive].sort());
  assert.equal(w.store.unclassified(SID).length, 0);
  assert.ok(!w.warnings.some((x) => /gave up/.test(x)));
});

test("after a restart, a message that had used up its tries is asked again, with the shorter question", async (t) => {
  const w = world(t, slowOnLong);
  for (let i = 0; i < 20; i++) w.ask(`m${i}`, `Request ${i}`, 10 + i);
  w.say("new", "One more thing", 100);
  await w.event();
  const key = w.store.extractionForSource({ sessionId: SID, kind: "intent", sourceId: "new" });
  for (let i = 0; i < 4; i++) w.store.failExtraction(key, 300_000); // five tries used, as left by the previous version
  w.packets.length = 0;
  await w.engine.reconnect();
  await w.engine.idle();
  assert.deepEqual(offeredTo(w, "new").map((o) => o.length), [5]);
  assert.equal(w.store.unclassified(SID).length, 0);
  assert.ok(!w.warnings.some((x) => /gave up/.test(x)));
});

test("the model is given 60 seconds to answer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let asked;
  const sent = new Promise((resolve) => { asked = resolve; });
  const w = world(t, nothing, () => new Promise((resolve) => { setTimeout(resolve, 59_000, JSON.stringify({ v: 1, intents: [] })); asked(); }));
  w.say("m", "Sort the table", 10);
  const pass = w.event();
  await sent;
  t.mock.timers.tick(59_000);
  await pass;
  assert.equal(w.store.unclassified(SID).length, 0);
  assert.deepEqual(w.warnings, []);
});
