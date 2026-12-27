// The reader's queue on the real request store, with a made-up model and made-up transcripts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCommandCorrelator, createOriginStore } from "../../commandOrigins.mjs";
import { askStores } from "../../fixtures/askStores.mjs";
import { createAskStore } from "../store.mjs";
import { EXAMPLES, part } from "./examples.fixture.mjs";
import { createModelFor, createReader } from "./queue.mjs";

const PROJECT = "acme-shop";
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
const answer = (...parts) => JSON.stringify({ parts });
/** An answer that opens one line for the whole one-sentence message. */
const opens = (title) => answer(part([1], "request", title, { title }));

function box(t, { facts = {}, threads = {} } = {}) {
  const { store } = askStores(t, "reader-");
  const w = { clock: 1_000_000, lineProjects: [PROJECT, "other"], transcripts: {}, events: [], calls: [], warnings: [] };
  const asks = createAskStore({ handle: store.trackerHandle(), now: () => ++w.clock });
  w.asks = asks;
  /** The model: each call waits here until the test answers it. */
  const generate = (input) => new Promise((resolve, reject) => w.calls.push({ ...input, resolve, reject }));
  w.make = (extra = {}) => createReader({
    generate, store: asks, now: () => ++w.clock,
    listMessages: async (sid) => w.transcripts[sid] ?? [],
    modelFor: async (_sid, wanted) => wanted,
    lineEnabled: async (p) => w.lineProjects.includes(p),
    facts: async (sid) => facts[sid] ?? { led: true, project: PROJECT, own: false },
    thread: (sid) => ({ parts: (threads[sid] ?? [sid]).map((sessionId) => ({ sessionId })) }),
    publish: (e) => w.events.push(e),
    warn: (...a) => w.warnings.push(a.join(" ")),
    ...extra,
  });
  w.reader = w.make();
  w.write = (sid, role, text, extra = {}) => (w.transcripts[sid] ??= []).push({ info: { id: extra.id ?? `m${w.clock}`, role, time: { created: ++w.clock }, ...extra }, parts: [{ type: "text", text }] });
  /** The box accepted a message: in the transcript (unless it still waits for the running turn), and told to the reader. */
  w.says = (id, text, { sid = "ses_main", inTranscript = true, reader = w.reader } = {}) => {
    if (inTranscript) w.write(sid, "user", text, { id });
    reader.noteAccepted({ sessionId: sid, messageId: id, text });
  };
  w.titles = (project = PROJECT) => asks.recentAsks(project, 100).map((a) => a.title).sort();
  return w;
}

test("each of the prompt's examples files its lines in one go and says what it did", async (t) => {
  for (const [n, example] of EXAMPLES.entries()) {
    const w = box(t);
    const ids = Object.fromEntries(example.lines.map((l) => [l.id, w.asks.create({ project: PROJECT, title: l.title, session: "ses_main", opening: l.opening }).id]));
    w.says(`msg_${n}`, example.message);
    await flush();
    // The box names lines a1, a2… in opening order; the examples' own names are put in that order.
    const alias = Object.fromEntries(example.lines.map((l, i) => [l.id, `a${i + 1}`]));
    w.calls[0].resolve(answer(...example.parts.map((p) => ({ ...p, line: p.line && alias[p.line] }))));
    const [result] = await w.reader.settled([`msg_${n}`], 1000);
    assert.equal(result.state, "done");
    assert.deepEqual(result.decided.opened.map((o) => o.title), example.opens.map(([title]) => title));
    assert.deepEqual(result.decided.joined.map((j) => j.ask), example.joins.map(([ask]) => ids[ask.slice(4)]));
    assert.deepEqual(result.decided.unfiled, []);
    assert.deepEqual(w.titles(), [...example.lines.map((l) => l.title), ...example.opens.map(([title]) => title)].sort());
    assert.deepEqual(w.events, [{ kind: "asks.changed", payload: { project: PROJECT } }]);
  }
});

test("the reading keeps what is needed to replay it", async (t) => {
  const w = box(t);
  w.says("msg_1", "Sell gift cards. Thanks.");
  await flush();
  const raw = answer(part([1], "request", "Sell gift cards", { title: "Gift cards" }), part([2], "remark", "Says thanks", { owed: false }));
  w.calls[0].resolve({ text: raw, tokens: { input: 10, output: 2 } });
  await w.reader.settled(["msg_1"], 1000);
  const row = w.asks.reading("msg_1");
  const [ask] = w.asks.recentAsks(PROJECT, 10);
  assert.match(row.version, /^A-/);
  assert.equal(row.model, "anthropic/claude-opus-5-6");
  assert.deepEqual([JSON.parse(row.shown), JSON.parse(row.answer), JSON.parse(row.tokens)], [{}, raw, [{ input: 10, output: 2 }]]);
  assert.ok(row.ms > 0 && row.ended_at);
  assert.deepEqual(JSON.parse(row.decided), {
    opened: [{ ask: ask.id, title: "Gift cards", sentences: ["Sell gift cards."] }],
    joined: [],
    unfiled: [{ sentences: ["Thanks."], kind: "remark", wants: "Says thanks" }],
  });
  assert.deepEqual([ask.opening, ask.opened_message], ["Sell gift cards.", "msg_1"]);
  assert.deepEqual(w.asks.filed(PROJECT, 10), [{ messageId: "msg_1", ask: ask.id, how: "opened" }]);
});

test("a slow answer: waiting gives up, the reading stays pending, and it is filed when it comes", async (t) => {
  const w = box(t);
  w.says("msg_1", "Sell gift cards");
  assert.deepEqual(await w.reader.settled(["msg_1"], 20), [{ messageId: "msg_1", state: "pending", decided: null }]);
  w.calls[0].resolve(opens("Gift cards"));
  assert.equal((await w.reader.settled(["msg_1"], 1000))[0].state, "done");
});

test("a call that fails leaves the message to Manta", async (t) => {
  const w = box(t);
  w.says("msg_1", "Sell gift cards");
  await flush();
  w.calls[0].reject(new Error("overloaded"));
  assert.deepEqual(await w.reader.settled(["msg_1"], 1000), [{ messageId: "msg_1", state: "failed", decided: { problems: ["overloaded"] } }]);
  assert.deepEqual([w.titles(), w.events], [[], []]);
  assert.match(w.warnings[0], /msg_1 failed: overloaded/);
});

test("an invalid answer gets one retry with the reasons", async (t) => {
  const w = box(t);
  w.says("msg_1", "Sell gift cards");
  await flush();
  w.calls[0].resolve("no");
  await flush();
  assert.match(w.calls[1].instruction, /previous answer to this was refused\nnot readable/);
  w.calls[1].resolve(opens("Gift cards"));
  await w.reader.settled(["msg_1"], 1000);
  assert.deepEqual(w.titles(), ["Gift cards"]);
});

test("two invalid answers fail the reading", async (t) => {
  const w = box(t);
  w.says("msg_1", "Sell gift cards");
  await flush();
  w.calls[0].resolve("no");
  await flush();
  w.calls[1].resolve(answer());
  const [result] = await w.reader.settled(["msg_1"], 1000);
  assert.deepEqual(result, { messageId: "msg_1", state: "failed", decided: { problems: ["no part covers sentence 1"] } });
  assert.equal(w.calls.length, 2);
});

test("after 60 s in all the reading fails, and the late answer is dropped", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const w = box(t);
  w.says("msg_1", "Sell gift cards");
  await flush();
  t.mock.timers.tick(40_000);
  w.calls[0].resolve("no");
  await flush();
  t.mock.timers.tick(20_000);
  await flush();
  assert.equal(w.asks.reading("msg_1").state, "failed");
  assert.equal(w.calls[1].signal.aborted, true);
  w.calls[1].resolve(opens("Gift cards"));
  await flush();
  assert.deepEqual([w.titles(), w.events], [[], []]);
});

test("Manta files a message as the late reading arrives: one set of lines exists", async (t) => {
  const w = box(t);
  w.says("msg_1", "Sell gift cards");
  await flush();
  // Manta's side, as the tool does it: its lines and the reading's move in one transaction.
  w.asks.moveReading("msg_1", "pending", { state: "failed" });
  w.calls[0].resolve(opens("Gift cards"));
  w.asks.tx(() => {
    assert.equal(w.asks.moveReading("msg_1", "failed", { state: "lead" }), true);
    w.asks.create({ project: PROJECT, title: "Gift cards for the shop", session: "ses_main" });
  });
  await w.reader.settled(["msg_1"], 1000);
  assert.deepEqual(w.titles(), ["Gift cards for the shop"]);
  assert.equal(w.asks.reading("msg_1").state, "lead");
  assert.deepEqual(w.events, []);
});

test("two quick messages are read one at a time, the second on the list the first left", async (t) => {
  const w = box(t);
  w.says("msg_1", "Sell gift cards");
  w.says("msg_2", "Make them blue");
  await flush();
  assert.equal(w.calls.length, 1);
  w.calls[0].resolve(opens("Gift cards"));
  await flush();
  assert.equal(w.calls.length, 2);
  assert.match(w.calls[1].instruction, /a1 \| Gift cards \| opened at message 1 with: Sell gift cards\nLast used at message: a1:1\n/);
  assert.match(w.calls[1].instruction, /# MESSAGE 2 FROM THE PERSON\n\[1\] Make them blue/);
  w.calls[1].resolve(answer(part([1], "change", "Blue gift cards", { line: "a1", fit: "shown", words: "Gift cards" })));
  await w.reader.settled(["msg_1", "msg_2"], 1000);
  const [ask] = w.asks.recentAsks(PROJECT, 10);
  assert.deepEqual(w.asks.filed(PROJECT, 10), [{ messageId: "msg_1", ask: ask.id, how: "opened" }, { messageId: "msg_2", ask: ask.id, how: "added" }]);
});

test("another project doesn't wait for this one", async (t) => {
  const w = box(t, { facts: { ses_other: { led: true, project: "other", own: false } } });
  w.says("msg_1", "Sell gift cards");
  w.says("msg_2", "Paint the door", { sid: "ses_other" });
  await flush();
  assert.equal(w.calls.length, 2);
});

test("a message sent while the assistant works, not yet in the transcript, is read with what was written since the previous one", async (t) => {
  const w = box(t);
  w.write("ses_main", "assistant", "Older news.");
  w.write("ses_main", "user", "Sell gift cards", { id: "msg_0" });
  w.write("ses_main", "assistant", "Working on the cards.");
  w.write("ses_main", "assistant", "A task's result", { background: true });
  w.says("msg_1", "Make them blue", { inTranscript: false });
  await flush();
  const { instruction } = w.calls[0];
  assert.match(instruction, /<reply, after message 0>\nWorking on the cards\./);
  assert.doesNotMatch(instruction, /Older news|A task's result/);
  assert.match(instruction, /\[1\] Make them blue/);
});

test("after a handoff, what the replaced conversation said is still read", async (t) => {
  const w = box(t, { threads: { ses_new: ["ses_old", "ses_new"] } });
  w.write("ses_old", "user", "Sell gift cards", { id: "msg_0" });
  w.write("ses_old", "assistant", "Ten designs are ready.");
  w.says("msg_1", "Take the second", { sid: "ses_new" });
  await flush();
  assert.match(w.calls[0].instruction, /Ten designs are ready\./);
});

test("a slash command is read once the box has tied its message to it", async (t) => {
  const w = box(t);
  const timers = [];
  const correlator = createCommandCorrelator({
    origins: createOriginStore(), setTimer: (fn) => timers.push(fn),
    onTag: (c) => w.reader.noteAccepted({ sessionId: c.sessionId, messageId: c.messageID, text: `/${c.name} ${c.arguments}`.trim() }),
  });
  const win = correlator.openWindow("ses_main", { name: "review", arguments: "the menu page", userTyped: true });
  correlator.observeEnqueued("ses_main", "msg_1", "user");
  w.write("ses_main", "user", "A long template", { id: "msg_1" });
  win.finish({ ok: true });
  timers.shift()();
  await flush();
  assert.match(w.calls[0].instruction, /\[1\] \/review the menu page/);
});

test("Manta's own chat, side chats, projects without side chats and a card's answer are not read", async (t) => {
  const w = box(t, {
    facts: { ses_manta: { led: true, project: null, own: true }, ses_off: { led: true, project: "quiet", own: false }, ses_job: { led: false, project: PROJECT, own: false } },
    threads: { ses_side_2: ["ses_side", "ses_side_2"] },
  });
  const ask = w.asks.create({ project: PROJECT, title: "Gift cards", session: "ses_main" });
  w.asks.mark(ask.id, { work_session: "ses_side" });
  w.asks.decide("msg_card", ask.id, "ses_main", "card");
  for (const [id, sid] of [["msg_1", "ses_manta"], ["msg_2", "ses_off"], ["msg_3", "ses_job"], ["msg_4", "ses_side"], ["msg_5", "ses_side_2"], ["msg_card", "ses_main"]]) w.says(id, "Sell gift cards", { sid });
  const results = await w.reader.settled(["msg_1", "msg_2", "msg_3", "msg_4", "msg_5", "msg_card"], 1000);
  assert.deepEqual(results.map((r) => r.state), ["none", "none", "none", "none", "none", "none"]);
  assert.equal(w.calls.length, 0);
});

test("the answer to a card that belongs to no ask is read", async (t) => {
  const w = box(t);
  w.asks.decide("msg_1", "", "ses_main", "card");
  w.says("msg_1", "Sell gift cards");
  await flush();
  assert.equal(w.calls.length, 1);
});

test("after a restart, readings of the last hour run again and nothing doubles", async (t) => {
  const w = box(t);
  w.says("msg_old", "Paint the door");
  await flush();
  w.clock += 61 * 60 * 1000;
  w.says("msg_done", "Sell gift cards");
  w.says("msg_lost", "Make them blue");
  w.says("msg_queued", "Add a map", { inTranscript: false });
  await flush();
  // The box stopped with every reading unfinished: `w.calls` so far is never answered.
  const before = w.calls.length;
  const restarted = w.make();
  await restarted.start();
  await flush();
  assert.equal(w.asks.reading("msg_old").state, "failed");
  w.calls[before].resolve(opens("Gift cards"));
  await flush();
  w.calls[before + 1].resolve(opens("Blue cards"));
  await restarted.settled(["msg_done", "msg_lost", "msg_queued"], 1000);
  assert.deepEqual(w.titles(), ["Blue cards", "Gift cards"]);
  assert.deepEqual(["msg_done", "msg_lost", "msg_queued"].map((id) => w.asks.reading(id).state), ["done", "done", "failed"]);
  restarted.noteAccepted({ sessionId: "ses_main", messageId: "msg_done", text: "Sell gift cards" });
  await restarted.settled(["msg_done"], 1000);
  assert.equal(w.calls.length, before + 2);
});

test("the method's model when the box has it, else the conversation's own", async () => {
  const wanted = { providerID: "anthropic", modelID: "claude-opus-5-6" };
  const own = { providerID: "openai", modelID: "gpt-x" };
  const pick = (models, last = own) => createModelFor({ listModels: async () => models, lastUsedModel: async () => last })("ses_main", wanted);
  assert.deepEqual(await pick([{ providerID: "anthropic", id: "claude-opus-5-6" }]), wanted);
  assert.deepEqual(await pick([]), own);
  await assert.rejects(pick([], null), /no claude-opus-5-6/);
});

test("a reader without one of its dependencies says which", () => {
  assert.throws(() => createReader({}), /createReader needs generate/);
});
