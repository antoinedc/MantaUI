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
function world(t, reply = nothing) {
  const dir = mkdtempSync(join(tmpdir(), "manta-cap-"));
  let clock = 1_000;
  const store = createRequestStore({ path: join(dir, "state.sqlite"), now: () => clock++ });
  const packets = [], warnings = [];
  const engine = createRequestsEngine({ store, now: () => clock++, warn: (...args) => warnings.push(args.join(" ")), classifySession: async () => "led",
    oc: { listMessagesSince: async () => ({ messages: [], records: [], hasMore: false }), getMessage: async () => null },
    resolveWriter: async () => ({ providerID: "f", modelID: "m" }),
    generate: async ({ instruction }) => { const p = JSON.parse(instruction.slice(instruction.indexOf("\nPACKET=") + 8)); packets.push(p); return JSON.stringify(reply(p)); } });
  t.after(async () => { await engine.idle(); engine.stop(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.enroll({ sessionId: SID, projectSlug: "pilot-0123456789", enabled: true, sinceAt: 0 });
  const say = (id, text, createdAt) => { store.reserveHuman({ sessionId: SID, messageId: id, text, createdAt }); store.delivered({ sessionId: SID, messageId: id, origin: "user" }); };
  const ask = (id, text, createdAt) => { say(id, text, createdAt); return store.classify({ sessionId: SID, messageId: id, intents: [{ kind: "new", title: text.slice(0, 120), span: { start: 0, end: text.length, quote: text } }] })[0]; };
  const unsure = (id, text, createdAt) => { say(id, text, createdAt); return store.classify({ sessionId: SID, messageId: id, intents: [{ kind: "uncertain", span: { start: 0, end: text.length, quote: text } }] })[0]; };
  const answer = (id, completedAt, text = `Answer ${id}`) => store.rememberCompleted(SID, id, { messageId: id, parts: [{ partId: `${id}:text`, text, completedAt }], createdAt: completedAt - 1, completedAt, observedAt: completedAt });
  return { store, engine, packets, warnings, say, ask, unsure, answer, event: () => engine.observeRaw({ type: "session.step.ended", data: { sessionID: SID } }) };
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
