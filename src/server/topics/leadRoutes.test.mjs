// Consolidated work, phase 3c — the lead's topic routes (src/server/topics/leadRoutes.mjs) against a fake topics engine whose `lead.*`,
// `topicOfMessage` and `projectChatOf` have exactly the signatures of contract §7, and a fake binding (agents.mjs `bindTopicCall`, tested in
// agentsTopics.test.mjs). Pure: no opencode, no tmux, no store.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFounderTest, createTopicsLeadRoutes, pickEarlierPlainMessages, renderTurnContext, titleProblem, TOPICS_ONLY, TOPICS_UNAVAILABLE, TURN_CONTEXT_MAX_BYTES } from "./leadRoutes.mjs";

const allHuman = (list) => new Map(list.map((m) => [m.id, null]));
const SES = "ses_chat";
const TURN = "msg_u5";
const ASSISTANT = "msg_a5";

const user = (id, text = `text of ${id}`) => ({ info: { id, role: "user" }, parts: [{ type: "text", text }] });
const assistant = (id) => ({ info: { id, role: "assistant" }, parts: [{ type: "text", text: "ok" }] });

/** A chat: u1 a1 u2 a2 u3 a3 u4 a4 TURN. `placed`: message ids already in a topic. `human`: message ids a person typed (default every user message). */
function chat({ placed = {}, humanOnly = null, extra = [] } = {}) {
  const messages = [user("msg_u1"), assistant("msg_a1"), user("msg_u2"), assistant("msg_a2"), user("msg_u3"), assistant("msg_a3"), user("msg_u4"), assistant("msg_a4"), ...extra, user(TURN)];
  return { messages, placed, humanOnly };
}

function fixture(opts = {}) {
  const c = chat(opts);
  const calls = { lead: [], bind: [], listMessages: 0 };
  const leadAnswer = opts.leadAnswer ?? ((name) => ({ ok: true, ...(name === "start" ? { topicId: "t_new" } : {}) }));
  const engine = {
    lead: {
      start: async (a) => (calls.lead.push(["start", a]), leadAnswer("start", a)),
      suggest: async (a) => (calls.lead.push(["suggest", a]), leadAnswer("suggest", a)),
      done: async (a) => (calls.lead.push(["done", a]), leadAnswer("done", a)),
      title: async (a) => (calls.lead.push(["title", a]), leadAnswer("title", a)),
      turnContext: async (a) => (calls.lead.push(["turnContext", a]), opts.context ?? { ok: true, current: null, active: [] }),
    },
    topicOfMessage: async (sid, id) => (sid === SES ? (c.placed[id] ?? null) : null),
    projectChatOf: async (sid) => (opts.notProject ? null : sid === SES ? { slug: "envie-1", liveSessionId: SES } : null),
  };
  const routes = createTopicsLeadRoutes({
    engine: () => (opts.noEngine ? null : engine),
    bind: async (body, tool) => (calls.bind.push([tool, body]), opts.bindError ? { error: opts.bindError } : { sessionId: SES, turnMessageId: TURN, assistantMessageId: ASSISTANT }),
    listMessages: async () => (calls.listMessages++, c.messages),
    backgroundWhy: async (list) => new Map(list.map((m) => [m.id, c.humanOnly && !c.humanOnly.includes(m.id) ? "origin:plugin" : null])),
    log: { warn: () => {} },
  });
  return { routes, calls, engine };
}
const post = { sessionID: "ignored_forged_session", messageID: "msg_a5", callID: "call_1" };

test("every tool refuses outside a project chat, with the bound call's sentence, and the engine is never touched", async () => {
  const f = fixture({ bindError: TOPICS_ONLY });
  for (const [op, body] of [["start", { title: "Fix addresses" }], ["suggest", { topicId: "t_1" }], ["done", { topicId: "t_1", conclusion: "Done it.", kind: "done" }], ["title", { topicId: "t_1", title: "New name" }]]) {
    assert.deepEqual(await f.routes.handle(op, { ...post, ...body }), { ok: false, error: TOPICS_ONLY }, op);
  }
  assert.deepEqual(f.calls.lead, []);
  assert.deepEqual(f.calls.bind.map(([t]) => t), ["topic_start", "topic_suggest", "topic_done", "topic_title"]);
});

test("a box with no topics engine says so; an unknown operation names the valid ones", async () => {
  const f = fixture({ noEngine: true });
  assert.deepEqual(await f.routes.handle("start", { ...post, title: "Fix addresses" }), { ok: false, error: TOPICS_UNAVAILABLE });
  assert.deepEqual(await f.routes.turnContext(SES), { status: "ok", text: "" });
  const g = fixture();
  const r = await g.routes.handle("delete", post);
  assert.equal(r.ok, false);
  assert.match(r.error, /start, suggest, done and title/);
});

test("forged ids have no effect: the engine gets the BOUND call's session, message and reply, never the ones in the body", async () => {
  const f = fixture();
  const forged = { ...post, sessionID: "ses_other_project", messageID: "msg_forged", assistantMessageId: "msg_forged2", messageId: "msg_forged3", sessionId: "ses_other_project", messageIds: ["msg_u1"] };
  await f.routes.handle("start", { ...forged, title: "Fix cut-off addresses" });
  await f.routes.handle("suggest", { ...forged, topicId: "t_9" });
  await f.routes.handle("done", { ...forged, topicId: "t_9", conclusion: "Shipped.", kind: "done" });
  await f.routes.handle("title", { ...forged, topicId: "t_9", title: "Menu reader" });
  assert.deepEqual(f.calls.lead, [
    ["start", { sessionId: SES, messageId: TURN, title: "Fix cut-off addresses", messageIds: [] }],
    ["suggest", { sessionId: SES, assistantMessageId: ASSISTANT, topicId: "t_9" }],
    ["done", { sessionId: SES, topicId: "t_9", conclusion: "Shipped.", kind: "done" }],
    ["title", { sessionId: SES, topicId: "t_9", title: "Menu reader" }],
  ]);
});

test("topic_start without a promotion reads no messages; with earlierMessages it moves exactly the N most recent earlier plain human messages, oldest first", async () => {
  const f = fixture();
  const plain = await f.routes.handle("start", { ...post, title: "Switch iOS maps to Mapbox?" });
  assert.equal(plain.ok, true);
  assert.equal(plain.topicId, "t_new");
  assert.equal(f.calls.listMessages, 0, "no promotion, no read");
  const g = fixture();
  const r = await g.routes.handle("start", { ...post, title: "Switch iOS maps to Mapbox?", earlierMessages: 2 });
  assert.deepEqual(g.calls.lead[0][1].messageIds, ["msg_u3", "msg_u4"], "the two just before the message being answered");
  assert.equal(r.moved, 2);
  assert.match(r.promotion, /2 earlier messages moved/);
});

test("promotion skips messages already in a topic and messages no person typed; the message being answered and later ones never move", async () => {
  const f = fixture({ placed: { msg_u4: "t_old" }, humanOnly: ["msg_u1", "msg_u2", "msg_u4", TURN], extra: [user("msg_u_bg", "scheduled check-in"), user("msg_after")] });
  // msg_u4 is in a topic, msg_u3 and msg_u_bg were typed by nobody, so the two before the turn are u2 and u1
  const r = await f.routes.handle("start", { ...post, title: "Pricing the Pro plan", earlierMessages: 2 });
  assert.deepEqual(f.calls.lead[0][1].messageIds, ["msg_u1", "msg_u2"]);
  assert.equal(r.moved, 2);
  const none = await pickEarlierPlainMessages({ messages: chat().messages, turnMessageId: "msg_u1", n: 3, topicOf: () => null, backgroundWhy: allHuman });
  assert.deepEqual(none, { ids: [], texts: [], found: true }, "nothing is earlier than the first message");
});

test("fewer plain-chat messages than asked: it moves what exists and says how many", async () => {
  const f = fixture({ humanOnly: ["msg_u4", TURN] });
  const r = await f.routes.handle("start", { ...post, title: "Pricing the Pro plan", earlierMessages: 5 });
  assert.equal(r.ok, true);
  assert.deepEqual(f.calls.lead[0][1].messageIds, ["msg_u4"]);
  assert.equal(r.moved, 1);
  assert.match(r.promotion, /asked for 5.*only 1 plain-chat message existed/);
  const z = fixture({ humanOnly: [TURN] });
  const none = await z.routes.handle("start", { ...post, title: "Pricing the Pro plan", earlierMessages: 2 });
  assert.equal(none.ok, true);
  assert.equal(none.moved, 0);
});

test("a message being answered that is not in the part read moves nothing and says it could not be read", async () => {
  const picked = await pickEarlierPlainMessages({ messages: [user("msg_x")], turnMessageId: "msg_gone", n: 2, topicOf: () => null, backgroundWhy: allHuman });
  assert.deepEqual(picked, { ids: [], texts: [], found: false });
});

test("the engine's refusals are relayed verbatim", async () => {
  const sentences = { start: 'This message is already in "Fix addresses"', done: "Dev's task is still running", suggest: "That topic isn't in this project", title: "No such topic" };
  const f = fixture({ leadAnswer: (name) => ({ ok: false, error: sentences[name] }) });
  assert.deepEqual(await f.routes.handle("start", { ...post, title: "Fix addresses" }), { ok: false, error: sentences.start });
  assert.deepEqual(await f.routes.handle("done", { ...post, topicId: "t_1", conclusion: "Finished.", kind: "done" }), { ok: false, error: sentences.done });
  assert.deepEqual(await f.routes.handle("suggest", { ...post, topicId: "t_1" }), { ok: false, error: sentences.suggest });
  assert.deepEqual(await f.routes.handle("title", { ...post, topicId: "t_1", title: "Fix" }), { ok: false, error: sentences.title });
});

test("topic_done: a conclusion is required, at most 600 characters, kind is done or stopped; nothing reaches the engine on a bad argument", async () => {
  const f = fixture();
  const done = (over) => f.routes.handle("done", { ...post, topicId: "t_1", conclusion: "Shipped.", kind: "done", ...over });
  assert.match((await done({ conclusion: "   " })).error, /conclusion/);
  assert.match((await done({ conclusion: "x".repeat(601) })).error, /601 characters; the limit is 600/);
  assert.match((await done({ kind: "quiet" })).error, /"done".*"stopped"/);
  assert.match((await done({ kind: undefined })).error, /"done".*"stopped"/);
  assert.match((await done({ topicId: "" })).error, /topicId is required/);
  assert.equal((await done({ conclusion: "x".repeat(600), kind: "stopped" })).ok, true);
  assert.equal(f.calls.lead.length, 1);
  assert.equal(f.calls.bind.length, 1, "a bad argument is refused before the call is used up");
});

test("titles are plain words: no slug, no quotes, no trailing full stop, at most 80 characters, one line", () => {
  for (const ok of ["Fix cut-off addresses on quotes", "Envie's menu reader", "Pricing the Pro plan", "Switch iOS maps to Mapbox?", "x".repeat(80)]) assert.equal(titleProblem(ok), null, ok);
  for (const bad of ["", "   ", "fix-address-cut-off", "fix_address_cut_off", 'Fix "quotes" now', "Fix 'quotes' now", "\u201cFix it\u201d", "Fix `code`", "Fix addresses.", "Two\nlines", "x".repeat(81)]) {
    assert.equal(typeof titleProblem(bad), "string", JSON.stringify(bad));
  }
});

test("topic_start and topic_title refuse a bad title, topic_start a bad earlierMessages, before the call is bound", async () => {
  const f = fixture();
  assert.match((await f.routes.handle("start", { ...post, title: "fix-address-cut-off" })).error, /identifier/);
  assert.match((await f.routes.handle("title", { ...post, topicId: "t_1", title: "Done." })).error, /full stop/);
  for (const earlier of [0, 9, 1.5, "2", -1]) assert.match((await f.routes.handle("start", { ...post, title: "Fix addresses", earlierMessages: earlier })).error, /whole number from 1 to 8/, String(earlier));
  assert.equal(f.calls.bind.length, 0);
});

test("turn context: nothing outside a project chat, one block for the message being answered, a refusal from the engine is try-again", async () => {
  const outside = fixture({ notProject: true });
  assert.deepEqual(await outside.routes.turnContext(SES), { status: "ok", text: "" });
  assert.equal(outside.calls.listMessages, 0);
  const f = fixture({ context: { ok: true, current: { id: "t_7", title: "Read menus", status: "inProgress", openWork: ["Dev: Read menus"], waiting: null }, active: [{ id: "t_8", title: "Pricing", status: "open" }] } });
  const r = await f.routes.turnContext(SES);
  assert.equal(r.status, "ok");
  assert.deepEqual(f.calls.lead[0], ["turnContext", { sessionId: SES, messageId: TURN }], "the newest user message of the chat is the one being answered");
  assert.match(r.text, /This message is in the topic "Read menus" \(id t_7\): in progress\./);
  assert.match(r.text, /Open work: Dev: Read menus\./);
  assert.match(r.text, /- t_8 · Pricing · open/);
  const broken = fixture({ context: { ok: false, error: "no store" } });
  assert.deepEqual(await broken.routes.turnContext(SES), { status: "unknown" });
});

test("turn context: a message with no topic lists the founder's two latest earlier messages that are in no topic (placed and background ones left out), oldest first", async () => {
  const f = fixture({ placed: { msg_u4: "t_old" }, humanOnly: ["msg_u1", "msg_u2", "msg_u4", TURN] });
  const r = await f.routes.turnContext(SES);
  assert.match(r.text, /^This message has no topic yet\.\nThe founder's latest earlier messages that are in no topic \(oldest first\):\n- text of msg_u1\n- text of msg_u2/);
  assert.ok(!r.text.includes("text of msg_u3") && !r.text.includes("text of msg_u4"), "msg_u3 was typed by nobody, msg_u4 is in a topic");
  // a message that has a topic shows no such list
  const placed = fixture({ context: { ok: true, current: { id: "t_1", title: "Read menus", status: "open" }, active: [] } });
  assert.ok(!(await placed.routes.turnContext(SES)).text.includes("earlier messages"));
  // the messages can't be read: the line is still given, without them
  const unreadable = createTopicsLeadRoutes({ engine: () => fixture().engine, bind: async () => ({}), listMessages: async (_s, o) => { if (o?.limit === 30) return chat().messages; throw new Error("opencode down"); }, backgroundWhy: allHuman, log: { warn: () => {} } });
  assert.equal((await unreadable.turnContext(SES)).text, `This message has no topic yet.`);
});

test("turn context text: a message with no topic says so; a topic whose history is in an old conversation carries its outcome and the last 3 exchanges; always ≤ 2 KB", () => {
  assert.equal(renderTurnContext({ ok: true, current: null, active: [] }), "This message has no topic yet.");
  const resumed = renderTurnContext({
    ok: true,
    current: { id: "t_3", title: "Read menus", status: "done", openWork: [], waiting: "Pick the mockup", source: { sessionId: "ses_old", title: "Menu reader chat" }, resume: { outcome: "Shipped the reader.", exchanges: ["one", "two", "three", "four"] } },
    active: [],
  });
  assert.match(resumed, /Waiting on the founder: Pick the mockup\./);
  assert.match(resumed, /conversation "Menu reader chat" \(session ses_old; read it with box_read/);
  assert.match(resumed, /Outcome: Shipped the reader\./);
  assert.ok(!resumed.includes("- one") && resumed.includes("- two") && resumed.includes("- four"), "the last three exchanges");
  const many = renderTurnContext({ ok: true, current: { id: "t_1", title: "T".repeat(300), status: "open", openWork: Array(30).fill("w".repeat(500)), waiting: "q".repeat(5000), source: { sessionId: "s", title: "x".repeat(900) }, resume: { whereItStood: "y".repeat(9000), exchanges: Array(9).fill("z".repeat(900)) } }, active: Array.from({ length: 200 }, (_, i) => ({ id: `t_${i}`, title: `Topic number ${i}`, status: "open" })) });
  assert.ok(Buffer.byteLength(many) <= TURN_CONTEXT_MAX_BYTES, `${Buffer.byteLength(many)} bytes`);
  assert.match(many, /… and \d+ more$/, "a list that doesn't fit says how many were left out");
  // §7a: the engine returns facts, never ready-made text; `waiting` is one plain line (a string) and never prints as an object
  assert.equal(renderTurnContext({ ok: true, text: "x".repeat(50), current: null, active: [] }), "This message has no topic yet.", "a `text` from the engine is not rendered");
  const waiting = renderTurnContext({ ok: true, current: { id: "t_4", title: "Pricing", status: "waiting", waiting: { kind: "question", text: "Pick one" }, openWork: [] }, active: [] });
  assert.ok(!waiting.includes("[object Object]") && !waiting.includes("Waiting on the founder"), waiting);
  assert.match(renderTurnContext({ ok: true, current: { id: "t_4", title: "Pricing", status: "waiting", waiting: "Which plan name do you want?", openWork: [] }, active: [] }), /Waiting on the founder: Which plan name do you want\?\./);
});

test("§7a: close, rename and suggest carry the BOUND chat's session, and the engine's refusal for another project's topic is relayed", async () => {
  const mine = new Set(["t_mine"]);
  const f = fixture({ leadAnswer: (name, a) => (name !== "start" && !mine.has(a.topicId) ? { ok: false, error: "That topic isn't in this chat." } : { ok: true }) });
  for (const [op, body] of [["suggest", {}], ["done", { conclusion: "Shipped.", kind: "done" }], ["title", { title: "Menu reader" }]]) {
    assert.deepEqual(await f.routes.handle(op, { ...post, sessionID: "ses_other_project", topicId: "t_theirs", ...body }), { ok: false, error: "That topic isn't in this chat." }, op);
    assert.equal((await f.routes.handle(op, { ...post, topicId: "t_mine", ...body })).ok, true, op);
  }
  for (const [name, a] of f.calls.lead) assert.equal(a.sessionId, SES, `${name} carries the chat's own session`);
  assert.equal(f.calls.lead.length, 6);
});

// ---- the founder rule is the shared one (`originVerdict`, background.mjs), over the box's own records ----

const T0 = 1_000_000;
const stamped = (id, at, text = `text of ${id}`) => ({ info: { id, role: "user", time: { created: at } }, parts: [{ type: "text", text }] });
const founderFixture = ({ records = {}, commands = {}, since = T0, scheduled = [] } = {}) =>
  createFounderTest({ originOf: (id) => records[id] ?? null, commandOf: (id) => commands[id] ?? null, coverageStart: () => since, scheduledJobs: () => scheduled });

test("promotion picks only the founder's messages by originVerdict: a recorded user message and a command the person ran count; other origins and unrecorded ones after the record began do not", async () => {
  const messages = [
    stamped("m_before", T0 - 500), // older than the origin record: the text decides
    stamped("m_typed", T0 + 10),
    stamped("m_plugin", T0 + 20),
    stamped("m_unrecorded", T0 + 30),
    stamped("m_command", T0 + 40, "/review the diff"),
    stamped("m_turn", T0 + 50),
  ];
  const backgroundWhy = founderFixture({ records: { m_typed: { origin: "user" }, m_plugin: { origin: "plugin" } }, commands: { m_command: { name: "review" } } });
  const picked = await pickEarlierPlainMessages({ messages, turnMessageId: "m_turn", n: 5, topicOf: () => null, backgroundWhy });
  assert.deepEqual(picked.ids, ["m_before", "m_typed", "m_command"]);
});

test("promotion on a message from before the record skips a program's text (peer prefix, scheduled prompt, a long text repeated 3 times) and keeps a person's", async () => {
  const repeated = "Check the deploy and report anything that looks off, then wait for the next run of this check. ".repeat(1);
  const messages = [
    stamped("m_peer", T0 - 900, '[Message from peer agent session "x" in workspace "w"] hi'),
    stamped("m_sched", T0 - 800, "Every hour: summarize open pull requests"),
    stamped("m_rep1", T0 - 700, repeated),
    stamped("m_rep2", T0 - 600, repeated),
    stamped("m_rep3", T0 - 500, repeated),
    stamped("m_person", T0 - 400, "Can we switch the maps to Mapbox?"),
    stamped("m_turn", T0 + 1),
  ];
  const backgroundWhy = founderFixture({ scheduled: [{ prompt: "Every hour: summarize open pull requests" }] });
  const picked = await pickEarlierPlainMessages({ messages, turnMessageId: "m_turn", n: 8, topicOf: () => null, backgroundWhy });
  assert.deepEqual(picked.ids, ["m_person"]);
});

test("a record of who typed that can't be read fails the promotion with its own sentence reaching the caller, never a guess", async () => {
  const backgroundWhy = createFounderTest({ originOf: () => null, commandOf: () => null, coverageStart: () => { throw new Error("the record of what the user typed isn't available on this box"); }, scheduledJobs: () => [] });
  await assert.rejects(pickEarlierPlainMessages({ messages: [stamped("a", 1), stamped("m_turn", 2)], turnMessageId: "m_turn", n: 1, topicOf: () => null, backgroundWhy }), /isn't available/);
});
