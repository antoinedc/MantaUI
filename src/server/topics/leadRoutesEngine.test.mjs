// Consolidated work, 3c on 3a — the lead's topic routes (leadRoutes.mjs) against the REAL topics engine (engine.mjs, built by liveKit.mjs over a scratch store).
// Only the binding to the verified live call (agents.mjs `bindTopicCall`, tested in agentsTopics.test.mjs) and opencode's message list are stand-ins.
import { test } from "node:test";
import assert from "node:assert/strict";
import { makeLive, job, HOUR, NOW } from "./liveKit.mjs";
import { createTopicsLeadRoutes } from "./leadRoutes.mjs";

const S = "ses_chat";
const TURN = "msg_turn";
const REPLY = "msg_reply";
const forged = { sessionID: "ses_forged", messageID: "msg_forged", callID: "call_1", sessionId: "ses_forged", messageId: "msg_forged", assistantMessageId: "msg_forged2", messageIds: ["msg_h1"] };

const userMsg = (id, at, text = `text of ${id}`) => ({ info: { id, role: "user", time: { created: at } }, parts: [{ type: "text", text }] });

const BASE = NOW - 10 * HOUR; // when the box began recording who sent each prompt
const ORIGINS = { msg_h1: "user", msg_bg: "schedule", msg_h2: "user", [TURN]: "user" };

async function withRoutes(spec, fn) {
  const w = makeLive({ origins: ORIGINS, coverageStart: BASE, history: (a) => (a.op === "assistantAfter" ? { id: REPLY } : a.op === "userBefore" ? { id: TURN } : a.op === "lastExchanges" ? { lines: ["asked about maps", "answered"] } : {}), ...spec });
  w.deps.replyWaitMs = 1;
  const base = BASE;
  const chat = {
    sessionId: S,
    messages: [userMsg("msg_h1", base + 1), userMsg("msg_bg", base + 2, "check the deploy"), userMsg("msg_h2", base + 3), userMsg(TURN, base + 4)],
  };
  const routes = createTopicsLeadRoutes({
    engine: () => w.engine,
    bind: async () => ({ sessionId: chat.sessionId, turnMessageId: TURN, assistantMessageId: REPLY }),
    listMessages: async () => chat.messages,
    log: { warn: () => {} },
  });
  try {
    await fn({ w, routes, chat });
  } finally {
    w.close();
  }
}

test("start makes no topic; suggest/title act on the verified call's chat, message and reply, never on the ids in the request body", async () => {
  await withRoutes({}, async ({ w, routes }) => {
    assert.deepEqual(await routes.handle("start", { ...forged, title: "Fix cut-off addresses", earlierMessages: 2 }), { ok: false, error: "Topics are retired; nothing was started." });
    assert.deepEqual(w.live.topicsOfThread(S), [], "no topic, no promotion");
    assert.equal(w.live.row(S, TURN), null);
    assert.deepEqual((await w.engine.membership({ sessionId: S })).cards, {});

    const topicId = w.topic("t_old", { title: "Fix cut-off addresses", messages: ["msg_h1"] });
    assert.deepEqual(await routes.handle("suggest", { ...forged, topicId }), { ok: true });
    assert.deepEqual(Object.keys((await w.engine.membership({ sessionId: S })).suggestions), [REPLY], "the suggestion's anchor is the bound reply, not assistantMessageId from the body");
    assert.deepEqual(await routes.handle("title", { ...forged, topicId, title: "Menu reader" }), { ok: true });
    assert.equal(w.live.topic(topicId).title, "Menu reader");
  });
});

const historyWithTexts = (a) => (a.op === "texts" ? { texts: Object.fromEntries((a.ids ?? []).map((id) => [id, `Please fix the cut-off addresses (${id})`])) } : a.op === "assistantAfter" ? { id: REPLY } : a.op === "userBefore" ? { id: TURN } : {});
const doneBody = { ...forged, topicId: "t_a", conclusion: "Fixed and shipped.", kind: "done" };

test("topic_done inside the chat's running turn posts the outcome card from the call: the caller is the verified call's session, never an id in the body", async () => {
  await withRoutes({ history: historyWithTexts, running: [S] }, async ({ w, routes }) => {
    w.topic("t_a", { messages: ["msg_h1"] });
    const r = await routes.handle("done", { ...doneBody, callerSessionId: "ses_forged" });
    assert.deepEqual(r, { ok: true });
    assert.equal(w.rec.posts.length, 1, "posted before the route returned, though the turn is still running");
    assert.equal(w.rec.posts[0].sid, S);
    assert.equal(w.rec.posts[0].body.delivery, "steer");
    assert.equal(w.rec.posts[0].body.resume, false, "no model call of its own");
    await w.engine.pumpPosts();
    assert.equal(w.rec.posts.length, 1, "exactly once");
  });
});

test("topic_done: a body that names the running conversation as caller does not make the post in-turn (the bound session is not that conversation)", async () => {
  await withRoutes({ history: historyWithTexts, running: ["ses_next"], successors: { [S]: "ses_next" } }, async ({ w, routes }) => {
    w.topic("t_a", { messages: ["msg_h1"] });
    const r = await routes.handle("done", { ...doneBody, sessionID: "ses_next", sessionId: "ses_next", callerSessionId: "ses_next" });
    assert.deepEqual(r, { ok: true });
    assert.equal(w.rec.posts.length, 0, "held: the call's own session is not the running one");
  });
});

test("the engine's refusals reach the model word for word", async () => {
  await withRoutes({}, async ({ w, routes }) => {
    w.live.createThread({ project: "other", key: "ses_other", liveSessionId: "ses_other", createdBy: "migration" });
    w.live.createTopic({ id: "t_x", project: "other", threadKey: "ses_other", title: "Elsewhere", createdBy: "manta" });
    const notMine = { ok: false, error: "That topic isn't in this chat." };
    assert.deepEqual(await routes.handle("suggest", { ...forged, topicId: "t_x" }), notMine);
    assert.deepEqual(await routes.handle("done", { ...forged, topicId: "t_x", conclusion: "Shipped it.", kind: "done" }), notMine);
    assert.deepEqual(await routes.handle("title", { ...forged, topicId: "t_x", title: "Hijacked" }), notMine);
    assert.deepEqual(await routes.handle("done", { ...forged, topicId: "t_nope", conclusion: "Shipped it.", kind: "done" }), notMine);
    assert.equal(w.live.topic("t_x").title, "Elsewhere");
  });
});

test("a chat the engine hasn't sorted into topics gets the engine's own sentence", async () => {
  await withRoutes({ thread: false }, async ({ routes }) => {
    assert.deepEqual(await routes.handle("suggest", { ...forged, topicId: "t_a" }), { ok: false, error: "This chat isn't sorted into topics." });
    assert.deepEqual(await routes.turnContext(S), { status: "ok", text: "" }, "no topic line outside a project chat");
  });
});

test("the per-reply topic line is byte-identical while nothing changed: clock, repeated reads and insertion order do not move it", async () => {
  const build = async (order) => {
    let text;
    await withRoutes({ jobs: [job("j1", { title: "Fix cut-off addresses", status: "running" })] }, async ({ w, routes }) => {
      for (const id of order) w.topic(id, { title: `Topic ${id}`, messages: [`m_${id}`], at: w.clock.now - 3 * HOUR });
      w.live.linkJob("j1", "t_1", w.clock.now - HOUR);
      const first = (await routes.turnContext(S)).text;
      w.clock.now += 90_000;
      const second = (await routes.turnContext(S)).text;
      assert.equal(second, first, "a later clock changes nothing");
      assert.equal((await routes.turnContext(S)).text, first);
      assert.ok(first.length > 0 && !/\d{4}-\d{2}-\d{2}|\d{13}/.test(first), "no timestamps in the line");
      text = first;
    });
    return text;
  };
  const a = await build(["t_1", "t_2", "t_3"]);
  const b = await build(["t_3", "t_1", "t_2"]);
  assert.equal(b, a, "same topics, different creation order: same bytes (ties broken by id)");
  assert.match(a, /Other active topics of this project/);
});

test("the line changes when the state does: a topic that gains a message in a topic names it", async () => {
  await withRoutes({}, async ({ w, routes }) => {
    assert.equal((await routes.turnContext(S)).text, "", "a message with no topic, and no topic active: no line");
    w.topic("t_a", { title: "Fix addresses", messages: [TURN] });
    assert.match((await routes.turnContext(S)).text, /This message is in the topic "Fix addresses" \(id t_a\)/);
  });
});
