import { test } from "node:test";
import assert from "node:assert/strict";
import { makeLive, job, NOW, HOUR } from "./liveKit.mjs";
import { TOPICS_RETIRED_START } from "./lead.mjs";

const run = async (spec, fn) => {
  const w = makeLive({ history: (a) => (a.op === "assistantAfter" ? { id: `a_after_${a.messageId}` } : a.op === "userBefore" ? { id: "m_user_before" } : a.op === "lastExchanges" ? { lines: ["one", "two", "three"] } : {}), ...spec });
  w.deps.replyWaitMs = 1;
  try {
    await fn(w);
  } finally {
    w.close();
  }
};
const S = "ses_chat";

test("lead.start makes no topic: whatever it is asked (a title, earlier messages to promote, a message that already has a topic), it answers the retirement sentence and writes nothing", async () => {
  await run({}, async (w) => {
    const retired = { ok: false, error: TOPICS_RETIRED_START };
    assert.equal(TOPICS_RETIRED_START, "Topics are retired; nothing was started.");
    assert.deepEqual(await w.engine.lead.start({ sessionId: S, messageId: "m_now", title: "Fix the addresses", messageIds: [] }), retired);
    assert.deepEqual(await w.engine.lead.start({ sessionId: S, messageId: "m_now", title: "Billing", messageIds: ["m_e1", "m_e2", "m_now"] }), retired, "a promotion makes none either");
    w.topic("t_a", { title: "Existing", messages: ["m1"] });
    assert.deepEqual(await w.engine.lead.start({ sessionId: S, messageId: "m1", title: "New", messageIds: [] }), retired);
    assert.deepEqual(await w.engine.lead.start({ sessionId: "ses_nowhere", messageId: "m", title: "T", messageIds: [] }), retired, "the same sentence in a chat the box can't place");
    assert.deepEqual(await w.engine.lead.start(), retired);
    assert.deepEqual(w.live.topicsOfThread("ses_chat").map((t) => t.id), ["t_a"], "only the topic that already existed");
    assert.equal(w.live.row(S, "m_now"), null);
    assert.deepEqual((await w.engine.membership({ sessionId: S })).promotions, {});
    assert.deepEqual((await w.engine.membership({ sessionId: S })).cards, {});
  });
});

test("every lead call refuses a topic of another project, and a chat the box can't place — with one plain sentence", async () => {
  await run({}, async (w) => {
    w.live.createThread({ project: "other", key: "ses_other", liveSessionId: "ses_other", createdBy: "migration" });
    w.live.createTopic({ id: "t_x", project: "other", threadKey: "ses_other", title: "Elsewhere", createdBy: "manta" });
    const notMine = { ok: false, error: "That topic isn't in this chat." };
    assert.deepEqual(await w.engine.lead.suggest({ sessionId: S, assistantMessageId: "a1", topicId: "t_x" }), notMine);
    assert.deepEqual(await w.engine.lead.done({ sessionId: S, topicId: "t_x", conclusion: "x", kind: "done" }), notMine);
    assert.deepEqual(w.engine.lead.title({ sessionId: S, topicId: "t_x", title: "Hijacked" }), notMine);
    assert.equal(w.live.topic("t_x").title, "Elsewhere");
    assert.equal(w.live.topic("t_x").doneAt, null);
    const unplaced = { ok: false, error: "This chat isn't sorted into topics." };
    assert.deepEqual(await w.engine.lead.turnContext({ sessionId: "ses_nowhere", messageId: "m" }), unplaced);
  });
});

test("lead.topicInChat accepts a topic of this chat (also one a re-sort replaced), refuses another chat's topic, an unknown one and a chat the box can't place", async () => {
  await run({}, async (w) => {
    w.topic("t_mine", { title: "Logo" });
    w.live.createThread({ project: "other", key: "ses_other", liveSessionId: "ses_other", createdBy: "migration" });
    w.live.createTopic({ id: "t_x", project: "other", threadKey: "ses_other", title: "Elsewhere", createdBy: "manta" });
    assert.deepEqual(w.engine.lead.topicInChat({ sessionId: S, topicId: "t_mine" }), { ok: true, topicId: "t_mine" });
    assert.deepEqual(w.engine.lead.topicInChat({ sessionId: S, topicId: "t_x" }), { ok: false, error: "That topic isn't in this chat." });
    assert.deepEqual(w.engine.lead.topicInChat({ sessionId: S, topicId: "t_nope" }), { ok: false, error: "That topic isn't in this chat." });
    assert.deepEqual(w.engine.lead.topicInChat({ sessionId: "ses_nowhere", topicId: "t_mine" }), { ok: false, error: "This chat isn't sorted into topics." });
    w.store.write((h) => h.run("INSERT INTO topic_replaced (old_id, new_id, run_id, at) VALUES ('t_old', 't_mine', 'r', 1)"));
    assert.deepEqual(w.engine.lead.topicInChat({ sessionId: S, topicId: "t_old" }), { ok: true, topicId: "t_mine" });
  });
});

test("lead.suggest stores the line under the reply with the user message it answers; lead.title renames", async () => {
  await run({}, async (w) => {
    w.topic("t_a", { title: "Old title", messages: ["m1"] });
    assert.deepEqual(await w.engine.lead.suggest({ sessionId: S, assistantMessageId: "a_9", topicId: "t_a" }), { ok: true });
    assert.deepEqual((await w.engine.membership({ sessionId: S })).suggestions, { a_9: { topicId: "t_a", userMessageId: "m_user_before" } });
    assert.deepEqual(w.engine.lead.title({ sessionId: S, topicId: "t_a", title: "Better title" }), { ok: true });
    assert.equal(w.live.topic("t_a").title, "Better title");
    assert.equal(w.engine.lead.title({ sessionId: S, topicId: "t_a", title: "" }).ok, false);
  });
});

test("lead.turnContext returns plain facts: the current topic with its open work, one waiting line and its source, and the active topics", async () => {
  await run({ jobs: [job("j1", { title: "Fix addresses" })], asks: {} }, async (w) => {
    w.topic("t_cur", { title: "Addresses", messages: ["m_cur"], at: NOW - 3 * HOUR });
    w.live.linkJob("j1", "t_cur", NOW - HOUR);
    w.topic("t_act", { title: "Billing", messages: ["m_b"], at: NOW - 2 * HOUR });
    w.topic("t_done", { title: "Finished", messages: ["m_f"], at: NOW - 8 * HOUR, doneAt: NOW - 7 * HOUR });
    const r = await w.engine.lead.turnContext({ sessionId: S, messageId: "m_cur" });
    assert.deepEqual(r, {
      ok: true,
      current: { id: "t_cur", title: "Addresses", status: "inProgress", openWork: ["Dev: Fix addresses"], waiting: null, source: null, resume: null },
      active: [{ id: "t_cur", title: "Addresses", status: "inProgress" }, { id: "t_act", title: "Billing", status: "open" }], // newest first
    });
    assert.equal(JSON.stringify(r).includes("text"), false, "facts only: the engine returns no ready-made text");
    const plain = await w.engine.lead.turnContext({ sessionId: S, messageId: "m_plain" });
    assert.equal(plain.current, null);
    assert.deepEqual(plain.active.map((x) => x.id).sort(), ["t_act", "t_cur"], "done topics are not active");
  });
});

test("turnContext for a message in an old conversation carries what the resume needs: outcome, where it stood, the last three exchanges", async () => {
  await run({}, async (w) => {
    w.topic("t_h", { title: "Old billing", messages: [], createdBy: "migration" });
    w.live.saveNote("t_h", { asked: "q", whereItStood: "The invoices were half done." });
    w.store.write((h) => h.run("INSERT INTO topic_source (session_id, topic_id, run_id) VALUES ('ses_old', 't_h', 'r')"));
    const r = await w.engine.lead.turnContext({ sessionId: "ses_old", messageId: "m_x" });
    assert.deepEqual(r.current.source, { sessionId: "ses_old", title: "Old conversation" });
    assert.deepEqual(r.current.resume, { outcome: null, whereItStood: "The invoices were half done.", exchanges: ["one", "two", "three"] });
    assert.equal(r.current.waiting, null);
  });
});

test("turnContext's waiting is ONE plain line, a string", async () => {
  await run({ jobs: [job("j1", { childSessionID: "ses_ask" })], asks: { ses_ask: "question" } }, async (w) => {
    w.topic("t_a", { messages: ["m1"] });
    w.live.linkJob("j1", "t_a", NOW);
    const r = await w.engine.lead.turnContext({ sessionId: S, messageId: "m1" });
    assert.equal(r.current.waiting, '"Task j1" is asking you something', "a task's own session asks: the line names the task");
  });
});

test("a failure inside a lead call is one plain sentence to the model and a log line on the box", async () => {
  await run({}, async (w) => {
    w.topic("t_a", { messages: ["m1"] });
    w.live.setTitle = () => { throw new Error("/home/u/.manta/topics/state.sqlite: disk full"); };
    const r = w.engine.lead.title({ sessionId: S, topicId: "t_a", title: "New title" });
    assert.deepEqual(r, { ok: false, error: "Couldn't rename the topic just now." });
    assert.equal(JSON.stringify(r).includes("sqlite"), false);
    assert.ok(w.rec.logs.some((l) => /disk full/.test(l)));
  });
});
