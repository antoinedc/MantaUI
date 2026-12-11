// Consolidated work, 3c on 3a — the lead's topic routes (leadRoutes.mjs) against the REAL topics engine (engine.mjs, built by liveKit.mjs over a scratch store).
// Only the binding to the verified live call (agents.mjs `bindTopicCall`, tested in agentsTopics.test.mjs) and opencode's message list are stand-ins.
import { test } from "node:test";
import assert from "node:assert/strict";
import { makeLive, job, HOUR } from "./liveKit.mjs";
import { createFounderTest, createTopicsLeadRoutes } from "./leadRoutes.mjs";

const S = "ses_chat";
const TURN = "msg_turn";
const REPLY = "msg_reply";
const forged = { sessionID: "ses_forged", messageID: "msg_forged", callID: "call_1", sessionId: "ses_forged", messageId: "msg_forged", assistantMessageId: "msg_forged2", messageIds: ["msg_h1"] };

const userMsg = (id, at, text = `text of ${id}`) => ({ info: { id, role: "user", time: { created: at } }, parts: [{ type: "text", text }] });

async function withRoutes(spec, fn) {
  const w = makeLive({ history: (a) => (a.op === "assistantAfter" ? { id: REPLY } : a.op === "userBefore" ? { id: TURN } : a.op === "lastExchanges" ? { lines: ["asked about maps", "answered"] } : {}), ...spec });
  w.deps.replyWaitMs = 1;
  const base = w.clock.now - 10 * HOUR;
  const chat = {
    sessionId: S,
    messages: [userMsg("msg_h1", base + 1), userMsg("msg_bg", base + 2, "check the deploy"), userMsg("msg_h2", base + 3), userMsg(TURN, base + 4)],
    records: { msg_h1: { origin: "user" }, msg_bg: { origin: "schedule" }, msg_h2: { origin: "user" }, [TURN]: { origin: "user" } },
  };
  const routes = createTopicsLeadRoutes({
    engine: () => w.engine,
    bind: async () => ({ sessionId: chat.sessionId, turnMessageId: TURN, assistantMessageId: REPLY }),
    listMessages: async () => chat.messages,
    backgroundWhy: createFounderTest({ originOf: (id) => chat.records[id] ?? null, commandOf: () => null, coverageStart: () => base, scheduledJobs: () => [] }),
    log: { warn: () => {} },
  });
  try {
    await fn({ w, routes, chat });
  } finally {
    w.close();
  }
}

test("start/suggest/done/title act on the verified call's chat, message and reply, never on the ids in the request body", async () => {
  await withRoutes({}, async ({ w, routes }) => {
    const started = await routes.handle("start", { ...forged, title: "Fix cut-off addresses", earlierMessages: 2 });
    assert.equal(started.ok, true);
    const topicId = started.topicId;
    assert.equal(w.live.row(S, TURN).topic_id, topicId, "the message being answered, from the bound call");
    assert.equal(w.live.row("ses_forged", "msg_forged"), null);
    assert.deepEqual(w.live.membersOfTopic(topicId).map((m) => m.message_id), ["msg_h1", "msg_h2", TURN], "the founder's two earlier plain messages (the scheduled one skipped), not the forged list");
    assert.deepEqual((await w.engine.membership({ sessionId: S })).cards, { [REPLY]: topicId }, "the card hangs under the bound call's reply");

    assert.deepEqual(await routes.handle("suggest", { ...forged, topicId }), { ok: true });
    assert.deepEqual(Object.keys((await w.engine.membership({ sessionId: S })).suggestions), [REPLY], "the suggestion's anchor is the bound reply, not assistantMessageId from the body");
    assert.deepEqual(await routes.handle("title", { ...forged, topicId, title: "Menu reader" }), { ok: true });
    assert.equal(w.live.topic(topicId).title, "Menu reader");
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
    w.topic("t_a", { title: "Existing", messages: [TURN] });
    assert.deepEqual(await routes.handle("start", { ...forged, title: "Another one" }), { ok: false, error: "This message is already in Existing." });
  });
});

test("a chat the engine hasn't sorted into topics gets the engine's own sentence", async () => {
  await withRoutes({ thread: false }, async ({ routes }) => {
    assert.deepEqual(await routes.handle("start", { ...forged, title: "Fix addresses" }), { ok: false, error: "This chat isn't sorted into topics." });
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
    const plain = (await routes.turnContext(S)).text;
    assert.match(plain, /^This message has no topic yet\./);
    assert.match(plain, /- text of msg_h1\n- text of msg_h2/, "the founder's two latest plain messages; the scheduled one is left out");
    w.topic("t_a", { title: "Fix addresses", messages: [TURN] });
    assert.match((await routes.turnContext(S)).text, /This message is in the topic "Fix addresses" \(id t_a\)/);
  });
});
